// swift-tools-version:5.3
//
// Vendored copy of https://github.com/ionic-team/capacitor-swift-pm (8.6.2).
// The binary frameworks live in this folder, so iOS builds don't depend on
// GitHub release downloads. Refresh with `node scripts/vendor-ios.mjs --update`
// whenever @capacitor/ios is upgraded (it must stay on the same version).

import PackageDescription

let package = Package(
    name: "capacitor-swift-pm",
    products: [
        .library(name: "Capacitor", targets: ["Capacitor"]),
        .library(name: "Cordova", targets: ["Cordova"])
    ],
    dependencies: [],
    targets: [
        .binaryTarget(name: "Capacitor", path: "Capacitor.xcframework"),
        .binaryTarget(name: "Cordova", path: "Cordova.xcframework")
    ]
)
