# Local caching plan

_Drafted 13 Dec 2026 against `feat/electron-desktop`; built and measured the
same day. See **Results** first: measuring changed the plan._

## Results (13 Dec 2026)

Measured on real PostgreSQL 17, over HTTP through the API, with seeded
catalogues of 10 000 and 50 000 products.

| Step | Outcome |
|---|---|
| 1. Product images | **Done.** Sent `public, max-age=1y, immutable` (names change with every upload); private files stay `no-store`. Test: `invoiceIntegrity` F10 |
| 7. Desktop disk cache | **Checked, works.** The pinned self-signed HTTPS does not stop Chromium caching. The app's `--smoke` report has `httpCache.fromCache`, and the Desktop EXE workflow fails without it |
| 2. Store settings | **Not built.** `getSettings()` costs 0.1 ms. A cache would save nothing a person could notice, and would add a way to sell at an old VAT rate |
| 3. Permissions | **Not built.** `loadUserContext()` costs 0.5 ms per request. Same reasoning |
| Search (found while measuring) | **Fixed at the source instead of cached.** It read the whole catalogue on every keystroke and scan. Migration 075 adds indexes, the query is split per table, and the pool uses an SSD cost setting. Scan: 26 → 4 ms at 10k, 128 → 11 ms at 50k; typing "cable" 111 → 53 ms at 50k. Test: `productSearch` |
| 4. Reference lists on tills | **Not built.** The POS already loads categories once per screen; other lists open rarely, on 1–2 ms queries |
| 5. Catalogue on tills | **Not built.** The till already keeps each scanned code in memory (cleared on stock changes) and waits 250 ms after typing. With scans at 4–11 ms, a synced copy of the catalogue on every till is more risk than gain. Revisit only if a shop with 50k+ products finds two-letter searches or browsing slow (~65–110 ms there; trigram indexes need three letters) |
| 6. Report totals | Not measured yet; still only if a report is shown to be slow |

So: no new in-memory caches; one HTTP cache, one search fix.

---

_The original plan follows._

Goal: faster tills and less load on the server PC, **without** ever showing a
wrong price, wrong stock or a signed-out user as signed in, and without
leaving customer data on shared tills.

## Rules every cache must follow

1. **PostgreSQL stays the source of truth** for money, stock, prices at
   checkout, invoice numbers, cash drawers and sessions. A cache may speed up
   *reading*; the server re-checks everything when a sale is saved (it already
   does).
2. **Every cache says how it is cleared**: an event (save, socket message,
   sign-out) first, a time limit only as a safety net.
3. **Nothing personal on tills.** Customer lists, phones and balances are
   never stored on a till (an older build did this and it was removed: audit
   F-FE-05). Till caches live in memory and end with the sign-out.
4. **Measure before and after** (request id + timing in the logs): keep a
   cache only if it shows a real gain.

## No Redis (decided 13 Dec 2026)

Caches live in the API process's memory. The desktop server is one API
process on one PC; the data is small (settings, permissions, lists, under
1 MB of catalogue). Redis has no supported Windows build and would be
another service to bundle, supervise and update on every shop PC. When
Docker runs several API instances, PostgreSQL `LISTEN/NOTIFY` (already the
transport of the Socket.IO cluster adapter) tells the others to clear.
Redis fits the online services (partner/admin portals, Phase 10), not the
shop app.

## What exists today

| Where | Cached now |
|---|---|
| Server | Chart of accounts (journalService), cleared when an account changes |
| Next.js | `_next/static` files (hashed names, cached by the browser) |
| Tills | Nothing. Uploaded files, product images included, are sent `private, no-store` |
| Every API request | Session row + user + permissions read from the database |

## Where caching fits, in order

| # | What | Where | Cleared by | Gain | Effort |
|---|---|---|---|---|---|
| 1 | **Product images** | Till browser cache | New file name on every change | Biggest visible one: POS tiles stop re-downloading images | S |
| 2 | **Store settings** (VAT, store info, receipt options) | Server memory | Settings save; a cluster message when several API instances run | Fewer queries on every sale, receipt and PDF | S |
| 3 | **User permissions** | Server memory, ~30 s | Role / permission / user change (the code that already cuts their sockets) | One or two fewer queries on every API request | S–M |
| 4 | **Reference lists** (categories, payment methods, bank accounts, roles, units) | Till memory, per sign-in | A change event over the live connection; reload after reconnect | Screens open without waiting for the same lists | S |
| 5 | **POS product catalogue** (names, barcodes, variants, list prices; no stock, no customers) | Till memory while the POS is open | `product_updated` live events; full reload on reconnect | Instant search and barcode scan, even on a slow network | M |
| 6 | **Dashboard / report totals** | Server memory, 30–60 s | Time only (figures labelled "as of hh:mm") | Heavy reports stop recomputing on every open | M, only if measured slow |
| 7 | Desktop check | Electron disk cache | — | Confirm the server's proxy passes Next's cache headers to tills | XS |

### 1. Product images
- Serve product images from their own path with a content hash in the file
  name, sent `Cache-Control: public, max-age=31536000, immutable`. A new
  image gets a new name, so a till can never show an old one.
- Keep `private, no-store` for everything else in uploads (documents,
  reports, PDFs, which can hold customer data).

### 2. Store settings
- `appSettingsService.getSettings()` keeps the row in memory; `update…`
  replaces it. The desktop server runs one API process, so that is enough.
- Docker with several API instances (`SOCKET_CLUSTER=postgres`): clear the
  cache with PostgreSQL `LISTEN/NOTIFY` on save.

### 3. User permissions
- Cache `loadUserContext(userId)` (user + role + permissions), **not** the
  session check: the session row stays read on every request, so sign-out,
  force-logout and deactivation still take effect instantly.
- Clear a user's entry wherever `refreshUserSockets` / `refreshRoleSockets`
  is called today (role or permission change, user edit), plus a 30-second
  time limit as a safety net.

### 4. Reference lists on the till
- One small store per list, filled on first use, cleared on sign-out,
  reloaded after a socket reconnect (the app already has an `onReconnect`
  bus for this).

### 5. POS product catalogue
- Loaded when the POS opens: about 50 bytes per product line, so 10,000 lines
  is under 1 MB in memory.
- Kept current by the live `product_updated` events the server already
  sends.
- Stock is **not** taken from it. The price shown is a convenience only:
  checkout uses the server's price and stock, as today.
- Lives in memory, not localStorage or IndexedDB: gone at sign-out.

### 6. Report totals
- Only after timing shows a report is slow with real shop data.
- Short time limit, labelled "as of hh:mm" with a refresh button. Never
  used for anything that is saved.

## Not cached, on purpose

- Stock quantities used to decide a sale, prices at checkout, invoice
  numbers, cash drawer balances, payments.
- Sessions and sign-out state (must be instant).
- License state (read from the license file; cheap already).
- Customers and their balances on tills (privacy, F-FE-05).
- **Selling while the server is down** (an offline sale queue). It is not
  caching: it needs offline invoice numbering, overselling rules and VAT
  reconciliation. That would be a separate project with its own design, if
  shops ask for it.

## Order and checks

1 → 2 → 3 → 4 → 5, then 6 only if measured. Each step:
- a test that the cache is cleared by the event it names (save a setting
  and the next sale uses the new VAT rate; change a role and the next
  request has the new permissions; sign out and the till's memory caches
  are empty);
- timings before and after on a shop-sized database (seeded with 10,000
  products, 5 tills).
