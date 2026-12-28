# Release checklist

Endpaper releases are built by `.github/workflows/release.yml` on native GitHub runners. Windows x64 is the only package that was built and smoke tested on the development host. macOS and Linux packaging is configured but requires the workflow or a matching local runner.

## Checklist

1. Confirm the version in `apps/desktop/package.json` and `package.json`. The release tag must be `v` plus that desktop version, for example `v0.2.0-alpha.1`. Bump the version in a separate change before cutting a new release.
2. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, and `pnpm test:e2e`.
3. Run `pnpm dist:check`. It validates the icon signatures and dimensions, builder targets and signing settings, GitHub publisher, runtime updater dependency, and release workflow YAML.
4. On Windows, run `pnpm package:win` and `pnpm smoke:packaged`. On a clean Windows machine or VM, run `pnpm verify:installer`; it builds the installer, installs it silently into a unique temp directory, runs the installed-app smoke, uninstalls silently, and verifies the files were removed.
5. Set the optional signing and notarization secrets described below.
6. Push a new `v*` tag whose value matches the desktop version. The tag pipeline builds all three platforms, publishes a GitHub prerelease, and uploads workflow artifacts. A manual `workflow_dispatch` builds and uploads artifacts but does not publish unless `publish` is checked and the run is dispatched from the matching tag.
7. Check the GitHub release contains the installers, blockmaps, and update metadata files: `latest.yml`, `latest-mac.yml`, and `latest-linux.yml`. Auto-update reads these assets from the latest GitHub release.

No signing or notarization secret is embedded in the repository. With no secrets, the workflow is configured to build and upload unsigned artifacts. The no-secret workflow ran on all three native runners in run 52305404091 and produced unsigned artifacts.

## Platform commands

Run these from the repository root. Package scripts write to `apps/desktop/release/`, which is ignored by git.

| Command | Output |
|---|---|
| `pnpm package:win` | Windows x64 NSIS installer, blockmap, and `latest.yml` |
| `pnpm package:mac` | macOS x64 and arm64 `.dmg` and `.zip` files plus `latest-mac.yml` |
| `pnpm package:linux` | Linux x64 AppImage and deb plus `latest-linux.yml` |
| `pnpm package:linux:dir` | Unpacked Linux x64 directory for inspection |
| `pnpm dist:check` | Static release configuration check; no build or publish |
| `pnpm verify:signing -- --platform win --require-signing` | Fail when Windows signing credentials are missing |
| `pnpm verify:signing -- --platform mac --require-signing --require-notarization` | Require a macOS certificate and notarization credentials |
| `pnpm verify:signing -- --platform all` | Informational signing readiness for Windows and macOS |
| `pnpm verify:installer` | Full Windows installer install, installed-app smoke, and silent uninstall |
| `pnpm verify:update-download` | Local generic-feed updater check: real installer download to downloaded, SHA-512/size verification, Install enabled; never installs |

`ENDPAPER_INSTALLER_SKIP_BUILD=1` or `--skip-build` reuses an existing Windows installer. The installer check refuses to run when Endpaper is already installed or running, because the NSIS installer can replace or unregister an existing installation. Run it on a clean CI runner or VM.

`ENDPAPER_PUBLISH=always` makes any `package:*` command publish through electron-builder instead of only writing local files. Publishing needs `GH_TOKEN` (or `GITHUB_TOKEN`) with repository contents write access. The default is `never`.

## Signing and secrets

Set these in **Settings → Secrets and variables → Actions → Repository secrets**. They are optional for builds but required for signed/notarized artifacts.

| Purpose | Secret names used by the workflow | Notes |
|---|---|---|
| Windows Authenticode certificate | `WIN_CSC_LINK` or `CSC_LINK`; `WIN_CSC_KEY_PASSWORD` or `CSC_KEY_PASSWORD` | Put the base64-encoded PFX in the link secret. The workflow exposes both fallback names to electron-builder's Windows signing environment. |
| macOS Developer ID certificate | `MAC_CSC_LINK` or `CSC_LINK`; `MAC_CSC_KEY_PASSWORD` or `CSC_KEY_PASSWORD` | The workflow maps these to electron-builder's `CSC_LINK` and `CSC_KEY_PASSWORD` on the macOS runner. |
| Apple ID notarization | `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Set all three together. A partial set is a misconfiguration and electron-builder will fail. |
| GitHub publishing | `GH_TOKEN` | Optional in Actions. The workflow falls back to the built-in `github.token` with `contents: write`. For local publishing, export a PAT with contents write access as `GH_TOKEN`. |

Local `package:mac` and the signing preflight also accept `MAC_CSC_LINK`/`MAC_CSC_KEY_PASSWORD`. The preflight accepts the Apple API key trio (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) or `APPLE_KEYCHAIN_PROFILE` as alternatives when run directly. The release workflow currently wires the Apple ID trio only.

Run `pnpm verify:signing -- --platform all --require-signing --require-notarization` after exporting the secrets to check that the expected variables are present. This script checks presence only. It does not sign, notarize, validate a certificate, or inspect an artifact.

Windows signing uses electron-builder's native signtool path with SHA-256 when a certificate is configured. No `publisherName` is hardcoded because the certificate subject is not known until signing credentials exist. With signing configured, electron-builder can write the certificate's publisher name into `app-update.yml`; electron-updater's Windows verification remains enabled (`verifyUpdateCodeSignature: true`). Without a certificate, the unsigned package has no publisher name and no meaningful signature check. Treat unsigned local builds as test builds only.

macOS signing and notarization were not run. Unsigned macOS builds were produced in CI run 52305404091. The configuration enables hardened runtime, uses the Electron entitlement set in `apps/desktop/build/entitlements.mac.plist`, and omits `notarize: false`, so electron-builder notarizes when the Apple credentials are present. With no Apple credentials it warns and skips notarization.

## GitHub Actions

`.github/workflows/release.yml` runs on:

- `workflow_dispatch`, with an optional `publish` input.
- Push of any tag matching `v*`.

The matrix runs on `windows-latest`, `macos-latest`, and `ubuntu-latest`. It uses Node 24 and the pnpm version declared by `packageManager`, installs with `--frozen-lockfile`, runs `pnpm dist:check` and `pnpm build`, then runs the platform-specific `package:*` script with `--publish never` for manual runs or `--publish always` for tag pushes and opted-in manual runs. Each job uploads its installer files, blockmaps, and update metadata with `actions/upload-artifact`. The Windows job additionally runs `pnpm verify:installer` with `ENDPAPER_INSTALLER_SKIP_BUILD=1` against its freshly built installer.

Publishing needs a new tag that matches the desktop version. A new tag must not reuse a version that is already published. The workflow's `GH_TOKEN` uses `secrets.GH_TOKEN || github.token`, with `permissions.contents: write`. The publisher is configured for `SHYXIN/endpaper` and creates a prerelease. Remove or change `releaseType` only when the version graduates from alpha.

The existing `v0.2.0-alpha.0` and `v0.2.0-alpha.1` GitHub prereleases were created before this workflow and contain only the Windows installer and blockmap, not `latest.yml`. Auto-update needs a new release published by this workflow.

## Auto-update

`electron-updater` is a packaged runtime dependency. In the packaged app, the main process checks for updates once at startup. Downloads and installation are never automatic. The Updates drawer exposes `update-status`, `update-check-button`, `update-download-button`, and `update-install-button`; statuses are `idle`, `checking`, `available`, `not-available`, `downloading`, `downloaded`, and `error`.

The preload API is `window.endpaper.getUpdateStatus()`, `checkForUpdates()`, `downloadUpdate()`, `installUpdate()`, and `onUpdateStatus(callback)`. The callback returns an unsubscribe function. Only the main process talks to electron-updater.

Normal development builds, and the normal E2E launch, do not create an update feed or make update requests. Two explicit test controls exist:

- `ENDPAPER_UPDATE_DEV_FEED_URL=http://127.0.0.1:<port>/` enables a generic dev feed for a local `latest.yml` test. The E2E suite uses this to reach the `available` state without downloading. It never installs an update.
- `ENDPAPER_DISABLE_UPDATE_CHECK=1` disables update checks for packaged smoke and installer tests. `ENDPAPER_USER_DATA_DIR` isolates their Electron profile.

For end users, update checks need a published GitHub release with the platform metadata and artifact:

- Windows NSIS: `latest.yml`, the installer `.exe`, and its `.blockmap`.
- macOS: `latest-mac.yml` plus the `.zip` (used for updates) and `.dmg`.
- Linux: `latest-linux.yml` plus the `.AppImage`; the `.deb` is not an auto-update artifact.

The new version must be a greater semver than the installed version. When the metadata or network is unavailable, the drawer shows an `error` status and the rest of the app stays usable. Installation is only attempted after the user chooses **Download update** and then **Install and restart**. The E2E test stops at `available`; no downloaded or installed update is claimed.

## Local verification record for this change (2026-12-28)

On this Windows host, the following were checked:

- The custom icon sources and generated icon containers were validated, and the Windows x64 package was built with the new icon.
- `pnpm package:win` produced `Endpaper-Setup-0.2.0-alpha.1.exe`, its blockmap, and `latest.yml` with no code signing certificate configured.
- `pnpm smoke:packaged` passed against the new `win-unpacked` app, including the bundled MCP server.
- The real Electron updater test used a local generic `latest.yml` feed and reached `available`; the Download button was offered and the Install button stayed disabled.
- macOS and Linux packages were not built on this host. Signed Windows artifacts and notarized macOS artifacts were not produced.

The full installer automation was not run on this host because an existing Endpaper installation was detected. It ran successfully on the clean Windows CI runner in run 52305404091.

## CI run 52305404091 (2026-12-28)

All three jobs succeeded via manual workflow_dispatch with publish=false. Artifacts were uploaded for Windows, macOS, and Linux.

- Windows: Endpaper-Setup-0.2.0-alpha.1.exe, blockmap, and latest.yml built unsigned. The Verify Windows installer step passed: silent install to a unique temp path, installed-app and bundled-MCP smoke, silent uninstall, and removal check.
- macOS: unsigned x64 and arm64 dmg and zip artifacts with blockmaps built on macos-latest.
- Linux: unsigned x64 AppImage and deb artifacts built on ubuntu-latest.
- No GitHub release was published. Windows signing credentials and Apple notarization credentials were absent, so artifacts are unsigned and a real update download/install is still unverified.

## Windows signing and updater download checks (2026-12-29)

The Windows signing pipeline was exercised locally with an ephemeral self-signed code-signing certificate. The PFX and password were not committed and were removed after the check. With `CSC_LINK` and `CSC_KEY_PASSWORD` set, `pnpm package:win` signed `win-unpacked/Endpaper.exe`, the uninstaller and `Endpaper-Setup-0.2.0-alpha.1.exe`. `Get-AuthenticodeSignature` reported the correct signer certificate and thumbprint with status `UnknownError`, because the self-signed root is not trusted. The packaged `app-update.yml` contained `publisherName: Endpaper Test Signing`. `pnpm --filter @endpaper/desktop smoke:packaged` passed against that signed win-unpacked app. This verifies certificate loading, signtool invocation and publisher derivation; a publicly trusted certificate remains an external operator-supplied secret and was not tested.

`pnpm verify:update-download` requires a built Windows installer (`pnpm package:win` or `ENDPAPER_UPDATE_ARTIFACT`). It starts a local generic feed with a next-alpha `latest.yml` that points at the built installer, creates a temporary `dev-app-update.yml` for the dev Electron process (restored or removed afterwards), opens the real Update drawer and clicks Download. It waits for `downloaded`, requires the Install button to be enabled, checks the cached installer size and SHA-512, and removes its isolated cache and profile. It never calls Install and never launches the installer. On 2026-12-29 the script passed for the 122,866,880-byte signed installer: state `downloaded`, version `0.2.0-alpha.2`, SHA-512 verified, Install enabled, requests `/latest.yml`, the blockmap and the installer. This covers the download half of auto-update through a local feed, not a GitHub update publication or an installed update.

Manual run 52334879524 on commit `235a52c` passed the Windows package and silent installer lifecycle and the Linux package. Its macOS job was cancelled twice while queued for a hosted runner with no runner assigned. The latest successful macOS x64/arm64 dmg and zip artifacts therefore remain those from run 52305404091 on commit `f28250f`.
