# Vendored dependencies

Every third-party library this project uses is stored **inside the
repository**, so it keeps installing and building if a package is
unpublished or deprecated, a registry or CDN goes away, or the build machine
has no internet access.

| What | Where | Size | Verified by |
| --- | --- | --- | --- |
| npm packages (web app, API server, Capacitor, tooling): 991 | `vendor/npm/*.tgz` | ~316 MB | SHA-512 `integrity` from `package-lock.json` |
| Prisma schema engine (native binary the Prisma CLI downloads at install), 8 platforms | `vendor/prisma-engines/<commit>/<platform>/` | ~69 MB | SHA-256 published by Prisma |
| Fonts (Onest, Bebas Neue, Poppins): previously loaded from Google Fonts at runtime | `@fontsource/*` npm packages (vendored above), bundled into the web build | ~270 KB | npm integrity |
| iOS: Capacitor core frameworks (`capacitor-swift-pm`, normally downloaded by Xcode from GitHub releases) | `ios/vendor/capacitor-swift-pm/` | ~28 MB | SHA-256 from Capacitor's `Package.swift` |
| Android: every Gradle dependency (Android Gradle Plugin, AndroidX, Kotlin, R8, lint, aapt2 for Linux/macOS/Windows) | `android/vendor/maven/` (Maven layout) | ~241 MB | captured from a verified build; aapt2 extras by Google's SHA-1 |
| Android: the Gradle build tool itself (wrapper distribution) | `android/vendor/gradle/*.part-*` (split under GitHub's 100 MB limit) | ~131 MB | SHA-256 from gradle.org/release-checksums |

Native npm binaries are kept for the platforms we use: Linux x64/arm64
(glibc and musl/Alpine), macOS (Apple silicon and Intel) and Windows x64.

## Daily use

```sh
npm run deps:install    # install everything from the repo: no npm registry, no Prisma CDN
npm run cap:sync        # also wires iOS/Android to their vendored copies
```

- `deps:install` loads `vendor/npm` into a project-local npm cache
  (`.npm-vendor-cache/`, git-ignored) and runs `npm ci --offline`. npm still
  checks every package against the lockfile hash.
- `cap:sync` builds the web app, runs `cap sync`, then
  `scripts/vendor-ios.mjs` (points Xcode at `ios/vendor/capacitor-swift-pm`
  instead of GitHub) and `scripts/vendor-android.mjs` (reassembles the Gradle
  zip that `gradle-wrapper.properties` points to). Run it once after cloning,
  before opening Android Studio or Xcode.
- `android/build.gradle` searches `android/vendor/maven` first, then Google
  Maven / Maven Central. CI builds with `./gradlew --offline` to prove nothing
  is missing.

CI, the Docker image and Vercel all install with `deps:install`. The Docker
image builds with networking disabled (`docker build --network=none .`).

## Adding or upgrading a dependency

| Changed | Then run | Commit |
| --- | --- | --- |
| any npm package (`npm install x`, upgrades, Dependabot) | `npm run deps:vendor` | `package-lock.json`, `vendor/npm`, `vendor/prisma-engines` |
| Prisma version | `npm run deps:vendor` (fetches the matching engines) | `vendor/prisma-engines` |
| `@capacitor/ios` version | `node scripts/vendor-ios.mjs --update` | `ios/vendor/capacitor-swift-pm` |
| Android libraries / Android Gradle Plugin | build once with an empty Gradle home, then capture (below) | `android/vendor/maven` |
| Gradle version | put the new `gradle-X-bin.zip` in `android/vendor/gradle` as `.part-NN` pieces (`split -b 60m -d -a 2`), update `SHA256SUMS`, `distributionUrl` and `distributionSha256Sum` | `android/vendor/gradle`, wrapper properties |

Re-vendoring Android libraries (needs an Android SDK and internet):

```sh
cd android
./gradlew -g /tmp/gradle-capture --no-daemon assembleDebug lintDebug bundleRelease
cd ..
node scripts/vendor-android.mjs --capture /tmp/gradle-capture
```

If `aapt2` changed version, also download its `-osx.jar` and `-windows.jar`
from `https://dl.google.com/dl/android/maven2/com/android/tools/build/aapt2/<version>/`
(check each against the `.sha1` next to it) into the same folder.

`npm run deps:check` (also run in CI) fails if anything is missing, corrupt,
or out of date with the lockfile.

## What is still external

These are platforms or services, not libraries, so they can't be meaningfully
vendored:

- **Node.js, a JDK, Xcode and the Android SDK** (compilers and platform SDKs).
  The Android SDK comes from Google's SDK manager; install it as usual.
- **Base Docker image** (`node:22-alpine`). Mirror it to your own registry
  (for example AWS ECR) if you want to pin that too.
- **GitHub Actions** used by CI (`actions/checkout`, `setup-node`, ...).
- **Runtime services:** Supabase / AWS, SMTP, the App Store and Play Store.
