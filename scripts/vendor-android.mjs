#!/usr/bin/env node
/**
 * Android build dependencies, kept inside the repository:
 *
 *   android/vendor/maven/   every library Gradle needs (Android Gradle Plugin,
 *                           AndroidX, Kotlin, R8, lint, aapt2 for Linux/macOS/
 *                           Windows, ...), in Maven layout. android/build.gradle
 *                           searches it before Google Maven / Maven Central.
 *   android/vendor/gradle/  the Gradle distribution the wrapper uses, split into
 *                           <60 MB parts (GitHub's file limit is 100 MB).
 *
 *   node scripts/vendor-android.mjs           # assemble + verify the Gradle zip
 *                                             # (runs as part of `npm run cap:sync`)
 *   node scripts/vendor-android.mjs --check   # CI: verify without writing
 *   node scripts/vendor-android.mjs --capture <gradle-user-home>
 *        After upgrading Android dependencies: build once with an empty Gradle
 *        home (`./gradlew -g /tmp/gh assembleDebug lintDebug bundleRelease`),
 *        then capture everything it downloaded into android/vendor/maven.
 *
 * The assembled zip (git-ignored) is what gradle-wrapper.properties points
 * at, so `./gradlew` never downloads Gradle.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "android", "vendor", "gradle");

const captureAt = process.argv.indexOf("--capture");
if (captureAt !== -1) {
  // Gradle cache layout: files-2.1/<group>/<module>/<version>/<sha1>/<file>
  // Maven layout:        <group/as/path>/<module>/<version>/<file>
  const cache = join(resolve(process.argv[captureAt + 1] ?? ""), "caches", "modules-2", "files-2.1");
  if (!existsSync(cache)) {
    console.error(`vendor-android: no Gradle cache at ${cache}`);
    process.exit(1);
  }
  const out = join(root, "android", "vendor", "maven");
  // Keep extra per-OS aapt2 jars: Gradle only downloads the host's.
  const keep = new Set();
  const aapt = join(out, "com", "android", "tools", "build", "aapt2");
  if (existsSync(aapt)) for (const v of readdirSync(aapt)) for (const f of readdirSync(join(aapt, v))) if (/-(osx|windows)\.jar$/.test(f)) keep.add(join(v, f));
  const saved = [...keep].map((rel) => [rel, readFileSync(join(aapt, rel))]);
  rmSync(out, { recursive: true, force: true });
  let n = 0;
  for (const group of readdirSync(cache)) {
    for (const mod of readdirSync(join(cache, group))) {
      for (const version of readdirSync(join(cache, group, mod))) {
        const target = join(out, ...group.split("."), mod, version);
        for (const hash of readdirSync(join(cache, group, mod, version))) {
          for (const f of readdirSync(join(cache, group, mod, version, hash))) {
            mkdirSync(target, { recursive: true });
            copyFileSync(join(cache, group, mod, version, hash, f), join(target, f));
            n++;
          }
        }
      }
    }
  }
  for (const [rel, buf] of saved) {
    if (existsSync(join(aapt, dirname(rel)))) writeFileSync(join(aapt, rel), buf);
  }
  console.log(`vendor-android: captured ${n} files into android/vendor/maven.`);
  console.log("If aapt2 changed version, also add its -osx and -windows jars (see docs/VENDORED_DEPENDENCIES.md).");
  process.exit(0);
}
const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8")
  .trim()
  .split("\n")
  .map((l) => l.trim().split(/\s+/));

let failed = false;
for (const [want, name] of sums) {
  const target = join(dir, name);
  const parts = readdirSync(dir)
    .filter((f) => f.startsWith(`${name}.part-`))
    .sort();
  if (parts.length === 0) {
    console.error(`vendor-android: no parts for ${name} in android/vendor/gradle`);
    failed = true;
    continue;
  }
  const buf = Buffer.concat(parts.map((p) => readFileSync(join(dir, p))));
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== want) {
    console.error(`vendor-android: ${name} checksum mismatch (${got} != ${want})`);
    failed = true;
    continue;
  }
  if (!process.argv.includes("--check")) {
    const current = existsSync(target) ? createHash("sha256").update(readFileSync(target)).digest("hex") : null;
    if (current !== want) writeFileSync(target, buf);
  }
  console.log(`vendor-android: ${name} verified (${parts.length} parts, sha256 ${want.slice(0, 12)}…)`);
}

const maven = join(root, "android", "vendor", "maven");
if (!existsSync(maven) || readdirSync(maven).length === 0) {
  console.error("vendor-android: android/vendor/maven is missing");
  failed = true;
}
process.exit(failed ? 1 : 0);
