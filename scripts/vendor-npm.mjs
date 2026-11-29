#!/usr/bin/env node
/**
 * Keeps a copy of every npm dependency inside the repository (vendor/npm/),
 * so the project installs and builds even if a package is unpublished,
 * deprecated, or the registry is unreachable.
 *
 *   node scripts/vendor-npm.mjs            # sync: after `npm install <pkg>` / upgrades
 *   node scripts/vendor-npm.mjs --check    # CI: fail if anything isn't vendored
 *   node scripts/vendor-npm.mjs --install  # install offline from vendor/npm only
 *
 * sync    For every package in package-lock.json used on a supported platform
 *         (below), makes sure vendor/npm/<name>-<version>.tgz exists and matches
 *         the lockfile's SHA-512 `integrity`, downloading it once if missing.
 *         Tarballs no longer in the lockfile are deleted.
 * --install
 *         Loads the vendored tarballs into a project-local npm cache, then runs
 *         `npm ci --offline` against it. No registry is contacted; npm still
 *         verifies every package against the lockfile's integrity hash.
 *
 * The lockfile itself is untouched (normal registry URLs), so `npm install`
 * keeps working as usual when you want to add or upgrade something.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { placeEngine, prepareEngine } from "./vendor-prisma.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = join(root, "package-lock.json");
const outDir = join(root, "vendor", "npm");
const CHECK = process.argv.includes("--check") || process.argv.includes("--install");
const INSTALL = process.argv.includes("--install");
const cacheDir = join(root, ".npm-vendor-cache");

// Platforms the project is built / developed / deployed on.
const SUPPORTED = [
  { os: "linux", cpu: "x64", libc: ["glibc", "musl"] }, // CI, Vercel, Docker (alpine = musl)
  { os: "linux", cpu: "arm64", libc: ["glibc", "musl"] }, // ARM servers (AWS Graviton), Docker on Apple silicon
  { os: "darwin", cpu: "arm64" }, // Macs (Apple silicon), iOS builds
  { os: "darwin", cpu: "x64" }, // Intel Macs
  { os: "win32", cpu: "x64" }, // Windows dev machines
];

const allows = (list, value) =>
  !list || list.some((x) => x === value || (x.startsWith("!") && x.slice(1) !== value));
const supported = (pkg) =>
  (!pkg.os && !pkg.cpu && !pkg.libc) ||
  SUPPORTED.some(
    (t) => allows(pkg.os, t.os) && allows(pkg.cpu, t.cpu) && (!pkg.libc || !t.libc || pkg.libc.some((l) => t.libc.includes(l))),
  );

const REGISTRY = "https://registry.npmjs.org/";

/** Tarball file name for a package path + version. */
function fileName(key, pkg) {
  const name = pkg.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
  return `${name.replace(/^@/, "").replace("/", "__")}-${pkg.version}.tgz`;
}

/** Original download URL (also reconstructs it for already-vendored entries). */
function sourceUrl(key, pkg) {
  if (pkg.resolved && !pkg.resolved.startsWith("file:")) return pkg.resolved;
  const name = pkg.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
  const base = name.split("/").pop();
  return `${REGISTRY}${name}/-/${base}-${pkg.version}.tgz`;
}

const sha = (algo, buf) => createHash(algo).update(buf).digest("base64");
function matches(buf, integrity) {
  // integrity may list several hashes; any match is fine.
  return integrity.split(/\s+/).some((entry) => {
    const [algo, want] = entry.split(/-(.+)/);
    return sha(algo, buf) === want;
  });
}

async function download(url, integrity) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!matches(buf, integrity)) throw new Error("integrity mismatch");
      return buf;
    } catch (err) {
      if (attempt === 4) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw new Error("unreachable");
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
mkdirSync(outDir, { recursive: true });

const wanted = new Map(); // file -> { url, integrity }
const problems = [];
for (const [key, pkg] of Object.entries(lock.packages)) {
  if (!key || pkg.link || !pkg.version) continue;
  if (!pkg.integrity) {
    problems.push(`${key}: no integrity hash in lockfile`);
    continue;
  }
  if (!supported(pkg)) continue;
  wanted.set(fileName(key, pkg), { url: sourceUrl(key, pkg), integrity: pkg.integrity });
}

// Fetch or verify tarballs.
const queue = [...wanted.entries()];
let fetched = 0;
await Promise.all(
  Array.from({ length: 12 }, async () => {
    while (queue.length) {
      const [file, { url, integrity }] = queue.shift();
      const path = join(outDir, file);
      if (existsSync(path) && matches(readFileSync(path), integrity)) continue;
      if (CHECK) {
        problems.push(`${file}: missing or corrupt in vendor/npm`);
        continue;
      }
      try {
        writeFileSync(path, await download(url, integrity));
        fetched++;
      } catch (err) {
        problems.push(err.message);
      }
    }
  }),
);

if (problems.length) {
  console.error(`vendor-npm: ${problems.length} problem(s):\n  ${problems.slice(0, 20).join("\n  ")}`);
  if (CHECK) console.error("Run `node scripts/vendor-npm.mjs` and commit vendor/npm + package-lock.json.");
  process.exit(1);
}

if (!CHECK) {
  let removed = 0;
  for (const f of readdirSync(outDir)) {
    if (f.endsWith(".tgz") && !wanted.has(f)) {
      unlinkSync(join(outDir, f));
      removed++;
    }
  }
  console.log(`vendor-npm: ${wanted.size} packages vendored (${fetched} downloaded, ${removed} removed).`);
} else {
  console.log(`vendor-npm: all ${wanted.size} packages are vendored and verified.`);
}

if (INSTALL) {
  // npm on Windows is npm.cmd; shell avoids spawn issues there.
  const npm = (args) => execFileSync("npm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  const files = [...wanted.keys()].map((f) => join("vendor", "npm", f));
  // Batches keep each command line short (Windows has an 8k limit).
  for (let i = 0; i < files.length; i += 80) {
    npm(["cache", "add", "--cache", cacheDir, "--loglevel", "error", ...files.slice(i, i + 80)]);
  }
  const extra = process.argv.slice(2).filter((a) => a !== "--install");
  // Prisma's native schema engine comes from vendor/prisma-engines, not the web.
  const engine = prepareEngine(cacheDir);
  if (engine) process.env.PRISMA_SCHEMA_ENGINE_BINARY = engine;
  npm(["ci", "--offline", "--cache", cacheDir, "--no-audit", "--no-fund", ...extra]);
  placeEngine(engine);
  console.log("vendor-npm: installed offline from vendor/npm.");
}
