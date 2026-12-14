# Building the helper

`release/release.sh <version>` builds the helper into `release/dist/<version>`: macOS for Apple Silicon and
Intel, and Linux for x64 and arm64 (glibc and musl). It also writes `SHA256SUMS`, the Homebrew formula and
`install.sh`.

The macOS builds are signed with the hardened runtime and the entitlements in `entitlements.plist`, then
notarized by Apple, which needs a Developer ID. The Linux builds are checked against `SHA256SUMS` by the installer
and by Homebrew.

## The iOS app's notices file

`cloud/app/ios.json` carries no `appStoreId` until the app has an App Store page. When it does, the owner sets
`latest.inStore` to `true` together with the app's real `appStoreId`; Update and the minimum screen need both.

Published releases: https://github.com/netchuu/homebrew-tap/releases
