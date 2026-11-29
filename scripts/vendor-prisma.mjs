#!/usr/bin/env node
/**
 * Prisma's CLI (generate / migrate / db pull) needs a native "schema engine"
 * that it normally downloads from binaries.prisma.sh at install time, outside
 * npm. Copies for every platform we build on live in vendor/prisma-engines/.
 *
 *   node scripts/vendor-prisma.mjs          # sync engines for the Prisma version in package-lock.json
 *   node scripts/vendor-prisma.mjs --check  # CI: fail if the engines aren't vendored
 *
 * scripts/vendor-npm.mjs --install calls prepareEngine()/placeEngine() so the
 * right engine is used during and after `npm ci`, with no download.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorRoot = join(root, "vendor", "prisma-engines");
const BASE = "https://binaries.prisma.sh/all_commits";

// Prisma binary targets for the platforms we build / deploy on.
export const TARGETS = [
  "debian-openssl-3.0.x", // Ubuntu / Debian (GitHub Actions, most Linux dev boxes)
  "rhel-openssl-3.0.x", // Amazon Linux 2023 / RHEL / Fedora (Vercel, AWS)
  "linux-musl-openssl-3.0.x", // Alpine (our Docker image)
  "linux-arm64-openssl-3.0.x", // ARM Linux (AWS Graviton)
  "linux-musl-arm64-openssl-3.0.x", // Alpine on ARM (Docker on Apple silicon)
  "darwin-arm64", // Apple silicon Macs
  "darwin", // Intel Macs
  "windows",
];

const fileFor = (target) => (target === "windows" ? "schema-engine.exe" : "schema-engine");

/** Engine commit hash, from the lockfile (works before node_modules exists). */
export function engineCommit() {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const v = lock.packages["node_modules/@prisma/engines-version"]?.version;
  const hash = v?.split(".").pop();
  if (!hash || !/^[0-9a-f]{40}$/.test(hash)) throw new Error(`vendor-prisma: can't read engine commit from lockfile (${v})`);
  return hash;
}

/** Prisma binary target for this machine, or null if we don't vendor one. */
export function currentTarget() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin";
  if (process.platform !== "linux") return null;
  const report = process.report?.getReport?.();
  const musl = existsSync("/etc/alpine-release") || !report?.header?.glibcVersionRuntime;
  const arm = process.arch === "arm64";
  if (musl) return arm ? "linux-musl-arm64-openssl-3.0.x" : "linux-musl-openssl-3.0.x";
  if (arm) return "linux-arm64-openssl-3.0.x";
  let os = "";
  try {
    os = readFileSync("/etc/os-release", "utf8").toLowerCase();
  } catch {
    /* unknown distro: assume debian-like */
  }
  return /^(id|id_like)=.*(rhel|fedora|centos|amzn)/m.test(os) ? "rhel-openssl-3.0.x" : "debian-openssl-3.0.x";
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function fetchBuf(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt === 4) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw new Error("unreachable");
}

async function sync({ check }) {
  const commit = engineCommit();
  const dir = join(vendorRoot, commit);
  const problems = [];
  for (const target of TARGETS) {
    const name = `${fileFor(target)}.gz`;
    const path = join(dir, target, name);
    const sumPath = `${path}.sha256`;
    const ok = existsSync(path) && existsSync(sumPath) && sha256(readFileSync(path)) === readFileSync(sumPath, "utf8").trim().split(/\s+/)[0];
    if (ok) continue;
    if (check) {
      problems.push(`${target}: missing or corrupt`);
      continue;
    }
    const url = `${BASE}/${commit}/${target}/${name}`;
    const [gz, sumTxt] = await Promise.all([fetchBuf(url), fetchBuf(`${url}.sha256`)]);
    const want = sumTxt.toString().trim().split(/\s+/)[0];
    if (sha256(gz) !== want) throw new Error(`vendor-prisma: ${target} checksum mismatch`);
    mkdirSync(join(dir, target), { recursive: true });
    writeFileSync(path, gz);
    writeFileSync(sumPath, `${want}  ${name}\n`);
    console.log(`vendor-prisma: ${target} verified`);
  }
  if (problems.length) {
    console.error(`vendor-prisma: engines for ${commit} not vendored:\n  ${problems.join("\n  ")}\nRun \`node scripts/vendor-prisma.mjs\`.`);
    process.exit(1);
  }
  if (!check && existsSync(vendorRoot)) {
    for (const d of readdirSync(vendorRoot)) if (d !== commit) rmSync(join(vendorRoot, d), { recursive: true, force: true });
  }
  console.log(`vendor-prisma: schema engine ${commit.slice(0, 12)}… vendored for ${TARGETS.length} platforms.`);
}

/**
 * Unpack this machine's engine into `cacheDir` and return its path (or null).
 * Used as PRISMA_SCHEMA_ENGINE_BINARY while `npm ci` runs `prisma generate`.
 */
export function prepareEngine(cacheDir) {
  const target = currentTarget();
  if (!target) return null;
  const gz = join(vendorRoot, engineCommit(), target, `${fileFor(target)}.gz`);
  if (!existsSync(gz)) {
    console.warn(`vendor-prisma: no vendored schema engine for ${target}; Prisma may try to download it.`);
    return null;
  }
  const out = join(cacheDir, "prisma", `${fileFor(target).replace("schema-engine", `schema-engine-${target}`)}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, gunzipSync(readFileSync(gz)));
  if (process.platform !== "win32") chmodSync(out, 0o755);
  return out;
}

/** After install: put the engine where Prisma looks first, so later commands find it. */
export function placeEngine(binary) {
  if (!binary) return;
  const enginesDir = join(root, "node_modules", "@prisma", "engines");
  if (!existsSync(enginesDir)) return;
  const dest = join(enginesDir, binary.split(/[\\/]/).pop());
  copyFileSync(binary, dest);
  if (process.platform !== "win32") chmodSync(dest, 0o755);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await sync({ check: process.argv.includes("--check") });
}
