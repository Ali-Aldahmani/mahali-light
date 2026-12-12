# Bytecra POS — Electron desktop + licensing plan

_Drafted 23 Nov 2026 against `main` @ 331c4f9 (v1.11.0). Licensing, code protection, restore-from-file, diagnostics and audit hardening added and re-ordered into phases 12 Dec 2026._

> **Scope.** The desktop build ships three things together: (a) the **Electron conversion** (one installer, server/till modes), (b) a **licensing + activation** system with an admin portal and (c) **code protection** (shipped code obfuscated, Electron fuses). Along the way it closes operational gaps found by reading the current code: backup restore-from-file, backup scheduler catch-up, diagnostics export, and audit-trail hardening.
>
> **How to read this.** Sections 1–3 are context (repo today, target architecture, audit prerequisites). **Section 4 is the phase plan** — the ordered build sequence; each phase points to its design detail. Sections 5–7 are cross-cutting (what changes, risks, order at a glance). **Sections 8–11 are the design reference** the phases link to. Nothing in 8–11 is a separate track; it is detail pulled out of the phases so each phase stays short.

## Status — 12 Dec 2026 (branch `feat/electron-desktop`)

| Phase | State | Commit |
|---|---|---|
| 0–2 Spike, shell, server-mode runtime | done | ce868f3 |
| 3 Offline licensing | done | 66b1310 |
| 4–5 Till mode, native features | done | e098a83 |
| 6 Installer, code protection, updates | done (installer built, not yet installed on a clean PC) | 66ff0e4 |
| 7 Restore from file · diagnostics · transactional audit (§11.1) | done; §11.2 hash chain not built (optional) | e59bfb5, bfecd04, 45aaeb7 |
| 8 Import an existing installation | done | 7ae8e38 |
| 9 Testing & pilot | automated tests green; **needs the owner**: key pair, code-signing certificate, clean-VM install, pilot shop. Electron end-to-end (Playwright) not built | — |
| 10 Online licensing + portals | not started (after the offline MVP is in shops; separate repos) | — |

Before the first shop build: `node tools/licensing/keygen.js` on your own PC and commit only `server/licensing/public-key.pem` (the build refuses to run without it); add the code-signing certificate as the `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` repository secrets (without it Windows SmartScreen warns on install). The CI PostgreSQL 16.6 download link was checked and works.

## 1. Where the repo is today

| Piece | Today | Notes for Electron |
| --- | --- | --- |
| API | `server/` — Express 4 + Socket.IO, CommonJS, runs from source (`node server/index.js`) | Runs unchanged inside Electron's Node. Already has `MAHALI_SERVER_MODE=server/client` (`server/utils/serverMode.js`) and built-in TLS (`server/utils/tlsCert.js`). |
| Database | PostgreSQL 16 container | Needs a native PostgreSQL on the server PC. Backups shell out to `pg_dump` / `pg_restore` (`MAHALI_PG_BIN_DIR`). |
| Frontend | `web/` — Next.js 15 App Router, 75 pages, **all client-side** (no route handlers, middleware, server actions or `next/headers`). `next.config.mjs` rewrites `/api` and `/files` to Express. | 16 dynamic routes (`[id]`, `[category]/[type]`) make a pure static export awkward — see decision D1. |
| Front door | Caddy container: HTTPS on 443, routes to Next / Express | Replace with Express itself (it already serves HTTPS). |
| PDFs | Puppeteer with a downloaded Chromium | Point at a browser already on the PC instead of shipping a second Chromium. |
| Printing | `hardware-agent/` — localhost HTTP service on each till for silent thermal printing | Electron does this natively (`webContents.print({ silent })`). Keep the agent for plain-browser tills. |
| Updates | `scripts/applyUpdate.js` swaps files then kills the container's PID 1 | Replace with `electron-updater`. **MVP:** keep the existing GitHub-releases check (`updateCheckService.js`). **Online phase:** point `electron-updater` at `partner.edaratech.com/updates/`, gated by a valid license (section 8). |
| Licensing | None today. Closest existing pieces: first-run setup code (`server/services/setupTokenService.js`) and the update check (`server/services/updateCheckService.js`). | New `server/licensing/` verify module + `mint.js` generator. Server PC is licensed; tills are not. See section 8. |
| Code protection | Source runs in the clear | Customer build obfuscates `server/` + `electron/` (licensing with the strongest settings) and locks the Electron runtime with fuses. Your repo stays plain source. See section 8.5. |
| Earlier Electron | Removed in f8f50dc (`electron/main.js`, `preload.js`, `config/appConfig.js`, `updater.js`). | Good starting point: config validation, cert pinning, IPC list. `web/` still guards every `window.electron?.` call (`web/types/global.d.ts`, `web/lib/config.ts`, `web/services/printService.ts` …). |

## 2. Target architecture — one installer, two modes

The same `BytecraPOS-Setup.exe` is installed on every PC. First launch asks **"This PC is the Server"** or **"This PC is a Till (client)"**; the answer is saved in `C:\ProgramData\BytecraPOS\config.json`.

```
                 SERVER PC  (Electron, mode = server)
 ┌─────────────────────────────────────────────────────────────┐
 │ Electron main process  — supervisor + tray icon             │
 │   ├─ PostgreSQL 16 (bundled portable binaries, 127.0.0.1)   │
 │   ├─ utilityProcess: Express API  (HTTPS :443, LAN)         │
 │   │     /api, /files, /socket.io  → handled by Express      │
 │   │     everything else          → proxied to Next          │
 │   └─ utilityProcess: Next standalone (127.0.0.1:3001 only)  │
 │ BrowserWindow → https://127.0.0.1  (cashier on this PC)     │
 └─────────────────────────────────────────────────────────────┘
            ▲ HTTPS + WebSocket over the shop LAN
  ┌─────────┴─────────┐     ┌──────────────────┐   ┌───────────────┐
  │ TILL (Electron,   │     │ TILL (Electron)  │   │ Phone/browser │
  │ mode = client)    │ ... │                  │   │ https://IP/m  │
  │ BrowserWindow →   │     └──────────────────┘   └───────────────┘
  │ https://SERVER_IP │
  │ + native printing │
  └───────────────────┘
```

Key point: **the business logic stays in one place** — the existing Express API on the server PC. Clients are thin Electron shells that load the UI from the server and add native abilities (silent printing, notifications, USB backup). No business code moves into Electron.

### Decisions (recommendation first)

- **D1 — Where the UI lives: served by the server (recommended)** vs. bundled into every client.
  Served: zero changes to the 75 pages, one UI version for the whole shop, updating the server updates every till's screens. Bundled would need a Next static export, which fights the 16 dynamic routes, and every till would need updating on every release.
- **D2 — Database: bundled portable PostgreSQL 16 managed by the app (recommended)** vs. asking the shop to install PostgreSQL separately.
  Bundled gives a one-click install and guarantees `pg_dump`/`pg_restore` versions match. Cost: ~35 MB in the installer and the app owns `initdb`, start/stop and upgrades.
- **D3 — Server keeps running when its window is closed.** The server PC's window closing must not take the tills down: close hides to the tray, "Quit" asks for confirmation if tills are connected, and the app starts at Windows login. (A later option: run the API + PostgreSQL as Windows services so they run before anyone signs in.)
- **D4 — Docker.** Keep `docker-compose.yml` working during the transition (the server code barely changes), then decide whether to retire it.

## 3. What the Software Engineering Audit changes in this plan

`SOFTWARE_ENGINEERING_AUDIT.md` (22 Nov 2026) says: keep the modular monolith, don't redesign — which this plan already does (all business logic stays in `server/`). Its weak spots are the **update / recovery lifecycle** and **operational robustness**, and those are exactly what an Electron desktop install leans on harder than Docker does (the server restarts every time the PC or app restarts; the app supervises the processes itself). Checked against the working tree on 23 Nov: the items below are still open.

### 3.1 Prerequisites — fix before (or as part of) Phase 2

| Finding | Why it matters more under Electron | Fix |
| --- | --- | --- |
| **F-MIG-04** category seed duplicates + overwrites on every boot | Under Docker the API boots rarely; under Electron it boots **every time the server PC starts the app**. Seven duplicate categories per launch, `requires_serial` reverted daily. | Seed reference data only when empty; de-duplicate; unique index. |
| **F-UPD-01** no guard against a DB newer than the code | electron-updater + a rollback (reinstall of the previous version) would run old code on a migrated schema. | Boot guard in `runMigrations` (refuse unknown `_migrations` rows, override env var). |
| **F-MIG-01** migrations abort on legacy dirty data → crash loop | The supervisor would restart-loop the API forever and re-run the pre-migration backup each time. | Pre-upgrade preflight (extend `scripts/reconcile.js`); the supervisor stops after N failed boots and shows the error in the tray instead of looping. |
| **F-MIG-03** 060/063 permissions not granted on upgraded installs | Every existing shop moved to Electron is an "upgraded install". | Migration granting the keys to Admin. |
| **F-OPS-01** no graceful shutdown (`SIGTERM → process.exit(0)`) | The app quits / updates / Windows shuts down far more often than a container stops; a backup or sale in flight is cut. | `server.close()` with deadline, stop schedulers, `pool.end()`. The supervisor sends a shutdown message over the `utilityProcess` channel and waits. |
| **F-OPS-02** `uncaughtException` logged, process keeps running | A supervisor can only restart a process that actually exits. | Exit non-zero; supervisor restarts with back-off. |
| **F-OPS-03** no DB timeouts, pool of 10 | Same risk, now on a desktop PC. | Pool options as the audit says; bundled PostgreSQL also gets `idle_in_transaction_session_timeout` in its `postgresql.conf`. |
| **F-BAK-05** backup reads `MAHALI_UPLOADS_DIR`, app reads `UPLOADS_DIR` | Native installs are exactly the case where they diverge → "completed" backup of an empty folder. | `uploadsDir()` → `getUploadsRoot()` (Electron also sets both, belt and braces). |
| **F-BAK-06** scheduler has **no missed-run catch-up** (`server/backup/scheduler.js`) | `node-cron` fires only while the process is alive. Under Docker it ran 24/7; a desktop server PC shut down overnight **silently skips the 02:00 nightly backup** — a shop could go days with no full backup. | On startup and periodically, compare each schedule's **last successful run** (new `last_success_at` per `scheduleKey`) against its cadence; if a window was missed while the PC was off, run one catch-up. Also set an explicit **timezone** on the cron schedules (Asia/Dubai) instead of relying on the PC's local time. |
| **F-INF-02** certificate: needs internet/openssl, 10-year leaf rejected by iOS | `server/utils/tlsCert.js` shells out to `openssl`, which a shop PC usually doesn't have (it looks for Git-for-Windows). | Generate in pure JS (`node-forge` or `@peculiar/x509`): local CA (10 y) + 800-day leaf with the server's IPs/hostname in SAN. Clients pin the CA fingerprint, so leaf renewal doesn't break pinning. |
| **F-FE-01** any settings-fetch failure sends tills to the setup wizard | Client tills now start before / while the server PC boots — this would hit every morning. | "Server unreachable" state with retry. |

### 3.2 Findings that Electron fixes or makes moot

- **F-UPD-01/02/03/04 (updater)** — `scripts/applyUpdate.js` is retired for Electron installs. Updates become a **code-signed installer** verified by `electron-updater` (sha512 in `latest.yml` + Authenticode signature), shipping `node_modules` inside the artifact — no `npm install` on the shop PC. Rollback = keep the previous installer in `ProgramData\BytecraPOS\updates\` and reinstall it (safe only because of the boot guard above + the pre-update backup).
- **F-BAK-01 (backups on the same Docker volume)** — no Docker volumes anymore. Still on the same disk by default, so the server first-run wizard **requires choosing an off-PC destination** (USB / NAS / second disk) or explicitly acknowledging the risk, and the tray shows backup age.
- **USB backup** — now possible because the API runs natively on Windows. Don't re-add `drivelist` (native rebuild hangs, commits 87eeaa1 / 5d29093, and it is undeclared — F-DEP-01); list removable drives from the Electron main process (e.g. `Get-Volume` via PowerShell, no native module).
- **F-FE-14 pcIdentifier collision** — Electron gives each till a stable install ID.
- **F-FE-08 Hardware Agent pairing UI missing** — Electron tills print natively; the agent is only for plain-browser tills.
- **F-INF-01/04 (image tags, container log rotation)** — not applicable; the supervisor rotates its own logs.
- **F-SEC-02 (ML sidecar)** — not shipped in the desktop build.

### 3.3 Things the audit says that adjust specific choices below

- **bcrypt:** use **`@node-rs/bcrypt`** (N-API prebuilt, no Electron rebuild, same hash format), not `bcryptjs` — `bcryptjs` is ~3× slower and the audit already flags bcrypt running while holding the drawer lock (F-OPS-03). Also clears the deprecated `node-pre-gyp` chain (F-DEP-01).
- **Bundled PostgreSQL** listens on a **non-default port** (e.g. 54329) with a random password — never 5432 / `postgres:postgres`, which the test bootstrap auto-probes (F-TST-02) and which may collide with an existing PostgreSQL on the PC.
- **`NODE_ENV=production`** is always set for the API child, so the `admin/admin123` seed (F-DB-05) can never run on a desktop install, and `requireSecureTransport` stays on.
- **`PORT` default mismatch** (3002 in code vs 3000 elsewhere, F-DOC-03) — the supervisor always sets `PORT` explicitly.
- **Electron keeps `localStorage` across restarts** like a browser profile, so F-FE-05 (customer PII cache) and F-FE-06 (cart survives sign-out) must be fixed before tills switch to Electron; additionally clear the `mahali.cache.*` keys on app start.
- **Don't delete `assets/` (icon, `installer.nsh`)** as the audit's tidy-up suggests (F-REPO-01) — they become used again. Do archive the obsolete PM2 / old-Electron docs (F-DOC-02) and write a new `docs/RELEASE.md` for the Electron release.
- **Restore round-trip test (F-BAK-02):** the Windows CI job has the bundled `pg_dump`/`pg_restore`, so the real dump → restore test the audit asks for fits naturally there.
- **Updates must respect the maintenance window (F-UPD-04):** install only when no drawer session is open (or after the manager confirms), enter maintenance mode, broadcast to tills, then quit.

## 4. Phases

Ordered by dependency: each phase builds on the ones before it. A tag like **[design: §8]** points to the reference section with the detail. The server-side robustness work in **Phase 7** (restore-from-file, diagnostics, audit hardening) is largely Electron-independent and may be built on `main` in parallel, like the audit prerequisites in 3.1 — it is placed at Phase 7 only because it must be in the build before the pilot ships.

### Phase 0 — Spike (prove the risky parts first)
1. Run `server/index.js` in an Electron `utilityProcess` with `ELECTRON_RUN_AS_NODE` semantics; confirm native modules load:
   - `bcrypt` → replace with `@node-rs/bcrypt` (see 3.3; history shows native rebuilds hanging — commits 87eeaa1, 5d29093).
   - `sharp` → works under Electron with prebuilt binaries; needs `asarUnpack`.
2. Run the Next standalone build (`web/.next/standalone/server.js`) in a second `utilityProcess`.
3. Start portable PostgreSQL 16 binaries from the app's resources: `initdb` into `C:\ProgramData\BytecraPOS\pgdata`, `pg_ctl start`, connect.
4. Generate a PDF with `puppeteer-core` using Microsoft Edge (`msedge.exe`, present on every Windows 10/11).

Exit: one throwaway Electron build opens the login page and signs in on a clean Windows VM.

### Phase 1 — Electron shell skeleton
- New `electron/` folder (CommonJS, like `server/`):
  - `main.js` — single-instance lock, mode routing, window creation, tray.
  - `config.js` — restore and extend the old `appConfig.js` (mode, serverHost, serverPort, pinned cert fingerprint, pcIdentifier, printers). Keep the strict key validators from the old `config:set`.
  - `preload.js` — `contextBridge` exposing `window.electron` (same shape as `web/types/global.d.ts` so `web/` needs almost no changes).
  - `pages/` — two small local screens: first-run mode chooser and "Connect to server" / "Server unreachable" pages.
- Root `package.json`: add `electron`, `electron-builder`, `electron-updater`; scripts `dev:electron`, `build:electron`, `dist`.
- `scripts/dev.js`: add an Electron dev mode that starts API + `next dev` + Electron pointed at them.

### Phase 2 — Server-mode runtime (includes the audit prerequisites in 3.1)
- `electron/server/supervisor.js` — starts, health-checks (`/api/health`) and restarts children with back-off; streams their logs to `C:\ProgramData\BytecraPOS\logs` (rotated).
- `electron/server/postgres.js` — first-run `initdb` (random superuser password, `listen_addresses=127.0.0.1`, non-default port, timeouts in `postgresql.conf`), start/stop on app start/quit, clean shutdown with `pg_ctl stop -m fast`. Set `MAHALI_PG_BIN_DIR` to the bundled `bin` so backups work.
- Secrets — first run generates `JWT_SECRET`, `MAHALI_BACKUP_SECRET`, the DB password; stored encrypted with Electron `safeStorage` (Windows DPAPI) and handed to the API as environment variables (replaces `.env`). The existing weak-secret guard in `server/index.js` still applies.
- Paths — `UPLOADS_DIR`, `TLS_DIR`, backups, update staging → `C:\ProgramData\BytecraPOS\…` (never inside the install folder, which is replaced on update).
- Front door (replaces Caddy):
  - Express listens on HTTPS `:443` (existing `loadTlsOptions`, with certificate generation moved to pure JS — see F-INF-02 in 3.1) and HTTP `:80` redirect.
  - Add a fallback route that proxies non-`/api|/files|/socket.io` requests to Next on `127.0.0.1:3001` (`http-proxy-middleware`). Mount it only when `MAHALI_SERVE_WEB=1`, so Docker keeps using Caddy.
  - Next stays bound to loopback; its existing `/api` rewrites become unused but harmless.
  - `requireSecureTransport` keeps working (requests are now `req.secure`); `TRUSTED_PROXIES` becomes empty.
- `MAHALI_SERVER_MODE=server` → background jobs run exactly as today.
- Tray menu: Open POS, Server status (DB / API / Web / connected tills), Show server address + QR for phones, Back up now, Open logs, Quit.
- Installer adds a Windows Firewall rule for 80/443 (extend `assets/installer.nsh`).
- Existing setup wizard (`/setup`, setup code) runs unchanged on first launch.

### Phase 3 — Licensing (offline MVP) — *must work before any shop install* · [design: §8]
The server PC must refuse to run business logic without a valid license. Offline-only for the MVP (no network calls); the design is in section 8.
- One-time Ed25519 key pair. **Public** key baked into the app; **private** key kept only by you (never in repo/installer).
- `electron/licensing/` (or `server/licensing/`) verify module: check signature with the public key, check the 2-of-3 Windows machine fingerprint, check plan/expiry/`updatesUntil`. Re-verified on every boot, fully offline.
- `mint.js` generator (runs on your device **or** later on the server — same signing function): request code → signed license. Also writes a ledger row for the admin portal (section 8.6).
- Wizard license step (server mode): show **Request Code**, accept pasted **License Code**, show plan + expiry.
- Write-protection middleware: when the license is missing/expired/invalid, block new sales/purchases/stock writes but keep reports, reprints, export and backups working (never lock the shop's data).
- Store the signed license in `C:\ProgramData\BytecraPOS\`.

### Phase 4 — Client (till) mode
- "Connect to server" screen: enter IP/hostname (optional later: LAN discovery via UDP broadcast or mDNS from the server). Calls `https://HOST/api/health`.
- **Certificate pinning instead of per-till certificate installs**: on first connect, show the server's local-CA SHA-256 fingerprint, admin confirms, store it. `session.setCertificateVerifyProc` accepts only certificates chained to that CA for that host (stronger than the old "accept any cert for serverIp" handler). Browsers/phones still follow `docs/HTTPS_SETUP.md`.
- `BrowserWindow` loads `https://SERVER_HOST/`. Block navigation and `window.open` to any other origin; open external links in the default browser.
- Preload bridge is exposed only when the page origin equals the configured server origin.
- Server-unreachable handling: a local offline page that retries; the app's own offline store (`web/store/offlineStore.ts`) covers short blips.
- Clients do **not** run the API or PostgreSQL. (The `MAHALI_SERVER_MODE=client` path in the API is no longer needed by Electron.)

### Phase 5 — Native features (re-wire `window.electron`)
Small `web/` changes, all behind the existing `window.electron?.` guards:

| Feature | Implementation |
| --- | --- |
| API / socket origin | `web/lib/config.ts`: when Electron loads the UI from the server, use same-origin (`''`) instead of `serverIp:port`. |
| PC identifier | Stable per-install ID from `config.json` → `X-PC-Identifier` (already wired in `web/services/http.ts`). |
| Silent thermal + A4 printing | IPC `print:receipt` / `print:invoice`: load the receipt/PDF in a hidden window, `webContents.print({ silent, deviceName })`. `printService.ts` prefers Electron, then Hardware Agent, then browser print. |
| Printer list / settings | IPC `print:get-printers` (`webContents.getPrintersAsync`), saved in `config.json`. |
| Desktop notifications | Electron `Notification` (`notificationStore.ts` already calls `notifyDesktop`). |
| Backup download / USB | Native save dialog; USB drive list now works because the API runs natively on Windows (impossible from Docker — see the old exit matrix). |
| Fullscreen / kiosk | F11 toggle (already in `useKeyboardShortcuts.ts`); optional kiosk mode per till. |
| Bug report screenshot | `webContents.capturePage()` (optional). |

PDF generation on the server: switch `server/services/pdfService.js` to `puppeteer-core` with `PUPPETEER_EXECUTABLE_PATH` = Edge (detected at start-up), keeping full `puppeteer` for Docker/Linux. Saves ~170 MB.

### Phase 6 — Packaging, code protection and updates · [design: §8.5]
- `electron-builder` NSIS installer (per-machine install, `assets/icon.ico`, `installer.nsh`). Bundle: Electron app, `server/`, `shared/`, production `node_modules`, `web/.next/standalone` + `static` + `public`, PostgreSQL 16 binaries (`extraResources`).
- `electron-updater` from GitHub Releases (`latest.yml`), replacing `scripts/applyUpdate.js` / `/api/app-updates/install` for Electron installs:
  - Server: download → run the pre-upgrade preflight (F-MIG-01) → wait until no drawer session is open or the manager confirms → maintenance mode + broadcast to tills → automatic backup → graceful shutdown of children → install → restart; migrations run at boot (`runMigrations`) behind the newer-schema boot guard. Keep the previous installer for rollback.
  - Clients: shell updates are rare (UI comes from the server). The API rejects a client whose `X-App-Version` shell is below a minimum and the client shows "Please update".
- Code-sign the installer (unsigned POS installers get blocked by SmartScreen/antivirus).
- **Protection step (section 8.5):** `scripts/build-desktop.js` copies `server/`, `shared/` and `electron/` to `build-desktop/app`, installs production dependencies, obfuscates the code, and packages that tree, never the plain source. `npm run dev` stays on plain source. See [DESKTOP_BUILD.md](DESKTOP_BUILD.md).
- CI: restore a `windows-latest` job in `.github/workflows/release.yml` that runs tests, builds `web`, runs the protection step, and publishes the installer.

### Phase 7 — Data safety & supportability · [design: §9, §10, §11]
Features that make the product safe to run unattended in a real shop and supportable from afar. Largely server-side and Electron-independent — can land on `main` early, but must be in the build before the pilot.
- **Restore from an uploaded file** (§9): signed backup manifest + preflight validation gate + archive-safety hardening. Prerequisite for Phase 8 migration and for moving a shop to a new licensed PC.
- **Diagnostics export & error capture** (§10): error-wording fixes first (surface the stack trace, truer fallback code, request-id), then client-error ingest + DB-down file fallback, then the signed diagnostics bundle the operator sends you.
- **Audit-trail hardening** (§11): transactional audit writes on critical paths; optional tamper-evident hash chain.
- (The backup scheduler missed-run catch-up + Asia/Dubai timezone, F-BAK-06, is already in the Phase 2 prerequisites.)

### Phase 8 — Migrate existing Docker shops · [uses §9]
- One-shot migration tool in the server-mode first-run wizard: "Import from an existing installation" accepting a backup archive made by the current backup feature (DB dump + uploads + config) and restoring it into the bundled PostgreSQL — reuses `server/backup/backupService.js` restore path. **It runs through the Phase 7 restore-from-file validation gate (§9)** (today there is no upload-to-restore endpoint; restore only works from a `backup_jobs` row whose file is on local disk). The same path serves moving a shop to a new licensed PC.
- Document the cut-over: back up in Docker → install Electron server → import → point tills at the new server → stop containers.
- **Done:** wizard button "Import from an existing installation" (`POST /api/setup/import`, setup code instead of an Admin sign-in, only while setup is unfinished); the desktop API restarts itself after a restore (`MAHALI_RESTART_AFTER_RESTORE`) so migrations run on older backups. A backup signed with another installation's key is "cannot check here" (warning), not "tampered"; "different shop" warns only when this install has data. Guide: [MIGRATING_TO_DESKTOP.md](MIGRATING_TO_DESKTOP.md).

### Phase 9 — Testing and pilot rollout
- Keep the existing Vitest suites (483 server tests) unchanged and green.
- New unit tests: config validation, supervisor restart logic (incl. "stop after N failed boots"), cert-pin verifier, origin gate in preload.
- Windows CI job: real `pg_dump` → `pg_restore` round trip with the bundled binaries (F-BAK-02), and upgrading a populated previous-release database with dirty rows (F-MIG-01, F-TST-04).
- End-to-end: Playwright's Electron support — server mode first run on a clean VM, client connect + pin, sale + silent print to a PDF printer, update from N-1 → N.
- Pilot in one shop with Docker kept as rollback for one release.
- **First paid shops ship here on the offline MVP:** licensed by hand via `mint.js`, updates still from GitHub, the "portal" being the mint ledger (§8.6).

### Phase 10 — Online licensing + portals (after the offline MVP is in real shops) · [design: §8.6]
Adds the network path; reuses the **same key pair, license format and verify code** from Phase 3, so the app's trust logic does not change.
- `partner.edaratech.com` (public): `POST /api/activate`, `POST /api/refresh`, `GET /updates/...`. Activation signs the license server-side (same function as `mint.js`); updates served only to valid licenses.
- `admin.edaratech.com` (private portal): the ledger from Phase 3 gains live columns — last seen, confirmed activation, remote **revoke** / **release machine**, tills in use.
- App: wizard gains online activation (key → activate), periodic refresh with grace period, `electron-updater` repointed from GitHub to `partner.edaratech.com/updates/`; the diagnostics bundle (§10) can upload directly.
- Both portals are a **separate web project / repo + database**, not part of this POS repo.

## 5. What changes vs. what stays

**Unchanged:** all business logic, routes, controllers, migrations, Socket.IO events, the 75 Next pages, permissions, setup wizard, backup format.

**Changed (small):** `web/lib/config.ts` origin logic, `web/services/printService.ts` priority, `server/services/pdfService.js` browser path, `server/utils/tlsCert.js` (pure-JS CA + leaf), `bcrypt` → `@node-rs/bcrypt`, an optional web-proxy fallback in `server/index.js`, new env knobs (`MAHALI_SERVE_WEB`) — plus the audit prerequisites in 3.1.

**New:** `electron/` (main, preload, config, supervisor, postgres manager, print, updater, local screens), `electron-builder` config, Windows CI job.

**Retired for Electron installs:** Caddy, `docker/`, `scripts/applyUpdate.js`; Hardware Agent becomes optional (only for plain-browser tills).

## 6. Risks

| Risk | Mitigation |
| --- | --- |
| Server PC closed / asleep → all tills stop | Tray + autostart, block sleep while serving (`powerSaveBlocker`), warn on Quit; later Windows services. |
| Native module rebuilds against Electron ABI | `@node-rs/bcrypt` (N-API, prebuilt); keep `sharp` prebuilt + `asarUnpack`; no `drivelist`; CI build on Windows. |
| A bad release crash-loops the shop's server (F-MIG-01, F-UPD-03) | Preflight before install, boot guard, supervisor gives up after N boots and offers "Roll back to previous version" from the tray. |
| Backups and database on the same disk (F-BAK-01) | First-run wizard requires an off-PC backup destination; tray warns when the last off-PC copy is old. |
| Bundled PostgreSQL upgrades (16 → 17) | Pin 16 for now; a future major upgrade goes through dump/restore with automatic backup. |
| Data loss on uninstall | Data lives in `ProgramData`, never deleted by the uninstaller unless the user ticks it. |
| Port 443/80 already used on the server PC (IIS, Skype…) | Detect at start-up, fall back to a configurable port and show it in the tray. |
| Antivirus / SmartScreen | Code signing certificate. |
| Version skew between server and tills | UI served by server; minimum-shell-version check via `X-App-Version`. |

## 7. Order at a glance

| # | Phase | Can start on `main` early? |
| --- | --- | --- |
| — | **Audit prerequisites (3.1)** — audit P0 / quick wins, useful for Docker shops too | Yes — before everything, parallel with the spike |
| 0 | Spike (native modules, PostgreSQL, PDF) | — |
| 1 | Electron shell skeleton | — |
| 2 | Server-mode runtime (+ 3.1 prereqs) | — |
| 3 | **Licensing (offline MVP)** — server refuses to run unlicensed | Verify round-trip (key-pair + `mint.js`) can be prototyped in parallel with Phase 0 |
| 4 | Client (till) mode — needs F-FE-01/05/06 first | — |
| 5 | Native features (printing, PDF) | — |
| 6 | Packaging, code protection (§8.5) & updates | — |
| 7 | **Data safety & supportability** (restore-from-file, diagnostics, audit hardening) | Yes — server-side, can land on `main` early; must be in the build before pilot |
| 8 | Migrate existing Docker shops (uses Phase 7 restore-from-file) | — |
| 9 | Testing & pilot — **ship the offline MVP to first paid shops** | — |
| 10 | Online licensing + portals (partner + admin) | Separate repo; after MVP is in real shops |

**Critical path, one line:** audit prereqs → server runs on one PC → **server refuses to run without a valid offline license** → tills → native printing → signed, protected installer → data-safety & diagnostics features → pilot (ship offline MVP) → online portals.

---

# Design reference (detail for the phases above)

## 8. Licensing, activation, code protection and portals
*Detail for Phase 3 (offline MVP), Phase 6 (code protection, §8.5) and Phase 10 (online, §8.6).*

### 8.1 Model
- **Only the server PC is licensed.** All business logic runs in the server's Express API, so one license covers the whole shop. Tills carry no key; if the server is unlicensed, nothing works anywhere. The license can also carry a **till limit** enforced by the server using each till's install ID.
- **Trust by signature, not by phone-home.** One Ed25519 key pair: the **private** key is held only by the vendor (and is portable — it runs the generator on any device); the **public** key is baked into the app and can only *verify*. A license can therefore be checked fully offline but never forged.

### 8.2 License types
| Type | Example | Expiry | Updates |
| --- | --- | --- | --- |
| Short | trial / monthly | yes | while active |
| Long | 1 year, renewable | yes | while active |
| Lifetime | one-time | never | `updatesUntil` date (e.g. 1 year), then a paid update plan |

All three are just fields (`plan`, `expiry`, `updatesUntil`, `tills`, `fingerprint`) inside the signed license, enforced locally.

### 8.3 Machine fingerprint (Windows)
Hash of three values, accepted when **2 of 3** still match so one hardware change doesn't lock the shop out:
- `MachineGuid` (registry) — changes on a Windows reinstall
- motherboard UUID (`Win32_ComputerSystemProduct`)
- system disk serial

### 8.4 Activation — offline MVP (Mode B)
1. Shop installs, picks **Server**, reaches the license step.
2. Wizard shows a **Request Code** = machine fingerprint + plan bought.
3. Shop sends it to the vendor.
4. Vendor runs `node mint.js --request "<code>" --plan lifetime --tills 10` → outputs a signed **License Code**.
5. Shop pastes it; the app verifies signature + fingerprint + dates and activates. Offline forever after; re-verified each boot.

Expiry handling (never lock data): warning banner 14 days out → after expiry (+grace), block new sales/purchases/stock writes → reports, reprints, export, backups stay available (UAE VAT: the shop must keep its records).

### 8.5 Code protection (customer build)
Repo stays plain source; the customer build is protected by the packaging step (Phase 6):
- **V8 bytecode (bytenode) was dropped** after testing in Phase 6. Electron 45's V8 checks a hash of the original source text before it accepts cached bytecode, so a `.jsc` file without its source is always rejected. This happened in both the main process and the utilityProcess.
- `server/`, `shared/` and `electron/` main-process code → **javascript-obfuscator**, light settings (renamed identifiers, encoded string table, no control-flow flattening, so the POS stays fast).
- `server/licensing/` → **javascript-obfuscator, strong settings** (control-flow flattening, dead code, RC4 string table): the hardest part to read or patch.
- **Electron fuses** on the shipped exe: no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, only the bundled `app.asar` loads, and its integrity is checked (a patched asar is refused). Without these, anyone could run or debug the shipped code as plain Node.
- `web/` → Next.js production build already minifies; runs in the browser, can't be fully hidden.
- Whole installer → **code-signed + sha512** verified by `electron-updater`.
- Honest limit: obfuscation deters casual copying, not a skilled cracker. The real leverage is that **updates + portal require a valid license**, so a cracked copy gets neither. Don't over-invest in anti-crack.

### 8.6 Portals
- **`admin.edaratech.com`** (private, vendor login) — the license ledger + database.
  - *MVP (ledger):* `mint.js` writes a row for every key issued; portal shows key id, plan, shop, issue date, **expiry**, `updatesUntil`, till limit, bound fingerprint, manual status (Active / Replaced / Refunded). Views: expiring in 30 days, expired, all lifetime, search by shop. Complete even though shops are offline, because minting is the single choke point that always logs.
  - *Online stage:* live columns light up — last seen, confirmed activation, remote **revoke** / **release machine**, tills in use.
- **`partner.edaratech.com`** (public, online stage) — `POST /api/activate`, `POST /api/refresh`, `GET /updates/...`. Signs licenses with the same private key at activation; serves updates only to valid licenses. Separate hostname from admin so the public endpoint exposes no portal.
- Both are a **separate web project/repo + database**, not part of the POS repo. The POS repo gains only `mint.js` and the verify module.

### 8.7 Private-key safety (the whole system depends on this)
- Never in repo, app, or installer — only the public key ships.
- Keep it encrypted (passphrase / OS keystore) and backed up offline. Lose it with no backup → can't sign new licenses (would need an app update with a new public key).
- If it leaks → rotate to a new key pair and ship an app update carrying the new public key.

## 9. Restore from an uploaded file (new feature)
*Detail for Phase 7; used by Phase 8 migration.*

Today restore only runs from a backup the app itself made, whose `backup_jobs` row and file are still on local disk (`POST /api/backup/restore/:jobId`). There is **no** endpoint to upload an arbitrary archive and restore it. Two things need it: Phase 8 migration, and moving a shop to a new licensed PC (restore onto a fresh, empty install). This section specifies that path.

### 9.1 Two failure cases to design against
- **A — junk / corrupt / non-backup file.** *Already handled safely* by `restoreFromBackup`: decrypt-up-front → `tar.x` throws on a non-archive → "No database dump inside backup archive" when no `-db.dump` → `pg_restore --single-transaction --exit-on-error` rolls back on any error, leaving the live DB unchanged. A wrong file of this kind just produces an error; data is safe.
- **B — a *valid* backup of the WRONG database (the real risk).** A structurally valid dump from a different app version, a different shop, or a much older backup can make `pg_restore` **succeed** and replace live data with the wrong data. There is no guard for this today (same blind spot as audit F-UPD-01). Section 9.3 is what stops it.

### 9.2 Signed manifest in every backup
Add `manifest.json` inside the archive (and keep restoring older, manifest-less archives as "unverified — proceed with confirmation"):
- app name, **app version**, **schema / migration version**
- **shop / database identity** — a stable install ID
- created-at timestamp
- **sha256 of the DB dump** (and of the uploads zip)
- an **Ed25519 signature** over the manifest — reuse the licensing key pair (section 8), so the app already ships the public key to verify it

### 9.3 Preflight validation gate — *file is guilty until proven ours*
On upload, before maintenance mode or `pg_restore` touches anything:
1. **Is it ours?** manifest present + signature valid → else reject: "This isn't a Bytecra POS backup."
2. **Intact?** sha256 of the dump matches the manifest → else "This backup file is corrupted."
3. **Compatible?** schema version vs the running app — **block newer-than-code** (would run old code on a migrated schema, F-UPD-01); allow older and migrate after restore.
4. **Same shop?** if the identity differs, show it plainly and require explicit confirm: "This backup is from a different shop (created &lt;date>, v&lt;ver>). Restore anyway?"
5. Only then run the existing safe, atomic restore.

### 9.4 Archive-safety hardening (untrusted input)
- Reject any tar/zip entry whose path escapes the restore dir (`../`, absolute paths) — tar/zip-slip guard.
- Cap total uncompressed size and entry count — decompression-bomb guard.
- Extract to a temp dir, validate, then move into place.
- **Uploads restore currently merges** into the existing uploads folder (stale files linger) — on a full restore from file, clear the uploads dir first (or restore into a clean dir and swap).

### 9.5 Endpoint & UI
- `POST /api/backup/restore-from-file` (Admin only): multipart upload → preflight (9.3) → return a verdict (ok / needs-confirm / rejected, with the manifest summary) → a second confirmed call runs the restore. Never restore on the first call.
- Wizard "Import from an existing installation" and Settings → Backup → "Restore from a file" both use this endpoint.

## 10. Diagnostics export + error-capture quality (new feature)
*Detail for Phase 7.*

Supporting remote shops needs a one-click way for the operator to send the vendor what went wrong. Today errors are persisted to `error_logs` (API errors via `server/middleware/errors.js`, plus `uncaughtException` / `unhandledRejection`), but there is **no download/export**, client-side errors are never captured, and a DB-down error is lost. This section covers both the export and the capture gaps.

### 10.1 What's saved today, and the gaps
- **Saved well:** known errors — `classifyError` maps DB/library errors to ~75 clear catalogued codes/messages (`shared/errorCodes.js`), with endpoint, method, user, PC id, timestamp and stack trace.
- **Gap A — client/browser errors never reach the server.** `web/components/ErrorBoundary.tsx` and `web/app/error.tsx` don't report; there's no POST ingest endpoint.
- **Gap B — DB-down errors are lost.** `errorLogService.logError` swallows its own insert failure (`console.warn` + return null), so the worst moments leave no saved record.
- **Gap C — unauthenticated 401s are dropped** (intentional anti-spam) — acceptable, note it.

### 10.2 Error-wording fixes (do these first — they decide if the export is usable)
- **Lead with the stack trace.** For unexpected errors the production *message* is generic and the *code* is misleading (see below); the real cause lives in `stack_trace`. The export and the log viewer must surface `stack_trace` prominently, or every mystery bug reads as a generic line.
- **Truer fallback code.** The catch-all in `classifyError` labels every unrecognised error `DB_QUERY_FAILED` even when it isn't a DB problem. Use `INTERNAL_ERROR` for non-DB fall-through so the code stops misleading triage.
- **Add a correlation id.** The HTTP response returns `requestId`, but it isn't stored on the `error_logs` row. Add a `request_id` column and persist it so a shop's "it failed at 2:05" maps to an exact row.

### 10.3 Capture fixes
- **POST ingest endpoint** (e.g. `POST /api/error-logs/client`, auth required, rate-limited) so tills/browser (`ErrorBoundary`) and the hardware agent can report client-side errors with `source='web'` / `source='hardware-agent'`.
- **File fallback in `logError`:** if the DB insert fails, append the error to a local JSONL file under `C:\ProgramData\BytecraPOS\logs\` so DB-outage errors are not lost; the diagnostics bundle includes that file.

### 10.4 Diagnostics bundle (the download the user sends you)
- Admin-only "Export diagnostics" (Settings → support, and a one-click from the error-log screen) producing **one downloadable file** containing:
  - `error_logs` rows for a chosen range (**including `stack_trace`**),
  - app version, **license id**, PC identifier, server mode,
  - recent server log lines + the DB-down fallback JSONL,
  - optional screenshot (Electron `capturePage`, noted in Phase 5 native features),
  - a manifest.
- **Sign or encrypt** the bundle with the licensing key pair (section 8) so you can tell it's genuine and unmodified when it arrives.
- Delivery is manual for the MVP (operator emails / sends the file); the online phase (section 8 / partner.edaratech.com) can add direct upload later.

## 11. Audit-trail hardening (new)
*Detail for Phase 7.*

The app already records a strong audit trail (`activity_log` via `server/utils/activityLog.js`, written from ~62 places; before/after values; kept indefinitely; `GET /api/audit/events` behind `audit.view`) and security events (login/logout/permission/role changes, plus a `login_attempts` table of every success + failure). Two weaknesses to close.

### 11.1 Guaranteed (transactional) audit writes on critical paths
- `logActivity` without a `client` is **best-effort** — a failed insert only `console.warn`s while the business action still commits, so a DB blip can drop the entry silently.
- Audit every financial / security-critical mutation (sales, returns, payments, price/stock edits, permission & role changes, user lifecycle) with the **transactional form** (`client` passed), so the audit row commits or rolls back with the change. Sweep the critical controllers/services to confirm they all do; add a test that a rolled-back business op leaves no orphan audit row and a committed one always has its row.
- **Done:** money, stock/cost, price and security mutations now pass `client` (see commit "critical changes and their audit entries commit together"); test `tests/integration/auditTransactional.test.js`.

### 11.2 Tamper-evident audit chain (optional, reuses the licensing key)
- `activity_log` is an ordinary table — append-only by convention only; DB access could alter/delete rows undetectably.
- *Status: not built.* Note: a shop holds only the licensing **public** key, so checkpoints cannot be signed with the vendor key on site; they would need a per-shop key (like the backup HMAC) or upload to the vendor (online phase).
- Add a lightweight hash chain: each row stores `prev_hash` + `row_hash = H(prev_hash || canonical row)`. Periodically **sign the latest `row_hash`** with the Ed25519 private key (section 8) and keep the signed checkpoints. Verifying the chain then detects any insert/edit/delete after the fact.
- Scope: turn on only if the audit trail must stand as *proof* (disputes, compliance, licensing/support claims). Not required for basic operation.
