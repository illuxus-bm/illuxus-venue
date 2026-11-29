#!/usr/bin/env node
/**
 * Keeps iOS builds independent of GitHub downloads.
 *
 * Capacitor's core iOS frameworks normally come from the Swift package
 * https://github.com/ionic-team/capacitor-swift-pm (binary .xcframework zips
 * attached to GitHub releases). A copy lives in ios/vendor/capacitor-swift-pm.
 *
 *   node scripts/vendor-ios.mjs           # repoint packages at the vendored copy
 *                                         # (runs after every `npm run cap:sync`)
 *   node scripts/vendor-ios.mjs --check   # CI: fail if versions drifted
 *   node scripts/vendor-ios.mjs --update  # re-vendor for the installed @capacitor/ios
 *
 * `cap sync` regenerates ios/App/CapApp-SPM/Package.swift with the GitHub URL,
 * and every Capacitor plugin's own Package.swift (in node_modules) points
 * there too; this script rewrites all of them to the local path.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = join(root, "ios", "vendor", "capacitor-swift-pm");
const REMOTE = "https://github.com/ionic-team/capacitor-swift-pm";
const remoteDep = /\.package\(\s*url:\s*"https:\/\/github\.com\/ionic-team\/capacitor-swift-pm(?:\.git)?"\s*,[^)]*\)/g;

const installedVersion = () =>
  JSON.parse(readFileSync(join(root, "node_modules", "@capacitor", "ios", "package.json"), "utf8")).version;
const vendoredVersion = () =>
  existsSync(join(vendorDir, "VERSION")) ? readFileSync(join(vendorDir, "VERSION"), "utf8").trim() : null;

function update() {
  const version = installedVersion();
  const tmp = mkdtempSync(join(tmpdir(), "cap-spm-"));
  try {
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", version, `${REMOTE}.git`, join(tmp, "src")], { stdio: "inherit" });
    const manifest = readFileSync(join(tmp, "src", "Package.swift"), "utf8");
    for (const m of manifest.matchAll(/name:\s*"(\w+)",\s*url:\s*"([^"]+)",\s*checksum:\s*"([0-9a-f]{64})"/g)) {
      const [, name, url, checksum] = m;
      const zip = join(tmp, `${name}.zip`);
      execFileSync("curl", ["-sSfL", "-o", zip, url], { stdio: "inherit" });
      const got = createHash("sha256").update(readFileSync(zip)).digest("hex");
      if (got !== checksum) throw new Error(`${name}: checksum mismatch (${got} != ${checksum})`);
      rmSync(join(vendorDir, `${name}.xcframework`), { recursive: true, force: true });
      execFileSync("unzip", ["-q", "-o", zip, "-d", vendorDir], { stdio: "inherit" });
      console.log(`vendor-ios: ${name}.xcframework ${version} verified`);
    }
    writeFileSync(join(vendorDir, "VERSION"), `${version}\n`);
    const pkg = readFileSync(join(vendorDir, "Package.swift"), "utf8").replace(/\(\d+\.\d+\.\d+\)/, `(${version})`);
    writeFileSync(join(vendorDir, "Package.swift"), pkg);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Every Package.swift that depends on the remote package. */
function manifests() {
  const found = [];
  const app = join(root, "ios", "App", "CapApp-SPM", "Package.swift");
  if (existsSync(app)) found.push(app);
  const scope = join(root, "node_modules", "@capacitor");
  if (existsSync(scope)) {
    for (const d of readdirSync(scope)) {
      const p = join(scope, d, "Package.swift");
      if (existsSync(p)) found.push(p);
    }
  }
  return found;
}

function repoint() {
  let changed = 0;
  for (const file of manifests()) {
    const src = readFileSync(file, "utf8");
    const rel = relative(dirname(file), vendorDir).split(sep).join("/");
    const out = src.replace(remoteDep, `.package(name: "capacitor-swift-pm", path: "${rel}")`);
    if (out !== src) {
      writeFileSync(file, out);
      changed++;
    }
  }
  console.log(`vendor-ios: ${changed} Package.swift file(s) now use ios/vendor/capacitor-swift-pm.`);
}

const args = process.argv.slice(2);
if (args.includes("--update")) update();

const installed = existsSync(join(root, "node_modules", "@capacitor", "ios")) ? installedVersion() : null;
const vendored = vendoredVersion();
if (installed && vendored !== installed) {
  console.error(
    `vendor-ios: vendored capacitor-swift-pm is ${vendored ?? "missing"} but @capacitor/ios is ${installed}.\n` +
      "Run `node scripts/vendor-ios.mjs --update` and commit ios/vendor.",
  );
  process.exit(1);
}
if (args.includes("--check")) {
  // Committed manifests only: node_modules copies are repointed by `cap:sync`.
  const remaining = manifests()
    .filter((f) => !f.includes(`${sep}node_modules${sep}`))
    .filter((f) => {
      remoteDep.lastIndex = 0;
      return remoteDep.test(readFileSync(f, "utf8"));
    });
  if (remaining.length) {
    console.error(`vendor-ios: still pointing at GitHub:\n  ${remaining.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`vendor-ios: capacitor-swift-pm ${vendored} vendored; no GitHub references.`);
} else {
  repoint();
}
