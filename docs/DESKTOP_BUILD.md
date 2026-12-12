# Building the Windows desktop installer

The repository stays plain source. `scripts/build-desktop.js` builds a
separate, protected copy and packages it.

## One-time setup (your PC)

1. **License key pair**: run `node tools/licensing/keygen.js` (see
   [LICENSING.md](LICENSING.md)). This writes `server/licensing/public-key.pem`,
   which ships in the installer. The private key stays in
   `~/.bytecra-licensing`, never in the repo. Back it up offline.
2. **PostgreSQL 16 binaries**: download the Windows x64 *binaries* zip from
   EnterpriseDB (not the installer) and unzip it. Use the `pgsql` folder as
   `--pg-dir` on the first build. It is copied to `vendor/postgres`, which is
   git-ignored.
3. **Code-signing certificate** (recommended): without one, Windows
   SmartScreen warns on every shop PC. Set `CSC_LINK` (the .pfx path or
   base64) and `CSC_KEY_PASSWORD` before building.

## Build

```powershell
node scripts/build-desktop.js --pg-dir "C:\pgsql"
```

The installer is written to `dist-desktop\BytecraPOS-Setup-<version>.exe`, next to
`latest.yml` (the update feed).

| Flag | Meaning |
|---|---|
| `--dir` | Builds an unpacked app (`dist-desktop\win-unpacked`) for testing, with no installer |
| `--skip-web` | Reuses the current `web/.next` build |
| `--no-protect` | Skips obfuscation (debugging only, never ship it) |
| `--allow-unlicensed` | Builds without a public key. That build can never accept a license, so use it only for throwaway tests |

What the build does:
1. Builds Next.js (standalone) and copies its static files.
2. Stages `electron/`, `server/`, `shared/` and `assets/` into
   `build-desktop/app` and installs **production** dependencies there.
   Puppeteer's Chromium is not downloaded: PDFs use the PC's Edge.
3. Obfuscates all main-process and API code, with the strongest settings for
   `server/licensing`. V8 bytecode is not used because Electron 45 rejects
   bytecode without its source; see the plan, §8.5.
4. Runs electron-builder, which produces a per-machine NSIS installer bundling
   PostgreSQL and the web app. Native modules are unpacked from the asar.
   Electron fuses lock the exe: it cannot run as plain Node, takes no
   `NODE_OPTIONS` or `--inspect`, and refuses a modified `app.asar`.

The installer:
- requires Windows 10+
- grants the Users group modify rights on `C:\ProgramData\BytecraPOS`
- adds a private/domain firewall rule for TCP 80/443/8443
- never deletes shop data on update; on uninstall it asks, defaulting to *keep*

## Releases and updates

Pushing a `v*.*.*` tag runs the `desktop` job in
`.github/workflows/release.yml`. That job runs the desktop tests on Windows,
builds with the PostgreSQL 16 zip, signs the installer if the
`WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` secrets exist, and attaches the
installer, blockmap and `latest.yml` to the GitHub release.

> The CI build needs `server/licensing/public-key.pem` committed. Only the
> **public** key goes in the repo. It is safe to publish.

Installed apps check the feed 1 minute after start and every 6 hours
(`electron/updater.js`):
- **Server PC**: downloads only if the license's update period covers the
  release. Installs only when the operator clicks *Install update* in the
  tray. It warns if cash drawers are open, puts the POS in maintenance
  mode, and takes a full backup. If the backup fails, the update is
  postponed and nothing changes. Then it stops PostgreSQL cleanly and runs the
  installer. Migrations run at the next start. The last 3 installers are
  kept in `C:\ProgramData\BytecraPOS\updates` for a rollback.
- **Tills**: install on the next restart.

Set `BYTECRA_DISABLE_UPDATES=1` to turn update checks off on a PC.
