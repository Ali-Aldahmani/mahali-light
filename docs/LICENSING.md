# Licensing — vendor guide (offline MVP)

Desktop installs of Bytecra POS need a license on the **server PC**. Tills are
covered by it. Docker installs are not affected. Design: `docs/ELECTRON_MIGRATION_PLAN.md` §8.

## One-time: create your key pair

```powershell
node tools/licensing/keygen.js
```

- Asks for a passphrase (12+ characters).
- Writes `private-key.pem` (encrypted with that passphrase) and
  `public-key.pem` to `%USERPROFILE%\.bytecra-licensing\` (`--home DIR` to
  choose another folder, e.g. an encrypted USB drive).
- Copies the public key to `server/licensing/public-key.pem`. **Commit that
  file** — builds without it cannot verify any license and stay unlicensed.

**The private key is the whole system.** Never commit, email or ship it.
Back up `private-key.pem` and the passphrase offline, separately. If you
lose both copies you can no longer issue licenses that existing builds
accept. If it leaks, run `keygen.js --force` (new pair), ship an update with
the new public key, and re-issue licenses.

## Issue a license

1. The shop opens **Settings → License** on the server PC and sends you the
   **request code** (`BPR1-…`). It contains only hashes of the PC's identity.
2. You run, on any machine that has your key folder:

   ```powershell
   node tools/licensing/mint.js --request "BPR1-..." --plan lifetime --shop "Al Noor Electricals" --tills 5
   node tools/licensing/mint.js --request "BPR1-..." --plan long --days 365 --shop "..."
   node tools/licensing/mint.js --request "BPR1-..." --plan short --days 30 --shop "..."
   ```

   `--updates-days N` limits updates (lifetime default: 365 days).
   `--tills N` caps signed-in devices other than the server PC (omit = unlimited).
   Set `BYTECRA_KEY_PASSPHRASE` to skip the passphrase prompt in scripts.
3. Send the printed **license code** (`BPL1-…`) back; they paste it and press
   **Activate**. Done — no internet needed, re-checked at every start.

The license binds to the PC: any 2 of (Windows install ID, motherboard,
system disk) must still match, so one hardware change is fine. A Windows
reinstall **plus** a new disk needs a new license (new request code).

## Ledger (the MVP admin portal)

Every license minted is appended to `ledger.jsonl` in your key folder.

```powershell
node tools/licensing/ledger.js                  # everything
node tools/licensing/ledger.js --expiring 30    # ending within 30 days
node tools/licensing/ledger.js --expired
node tools/licensing/ledger.js --shop noor
node tools/licensing/ledger.js --csv > licenses.csv
node tools/licensing/ledger.js --set-status <id> replaced   # or refunded / active
```

The online portals (admin.edaratech.com, partner.edaratech.com) are the
later phase 10; they reuse `server/licensing/format.js` `sign()` and this
ledger's fields.

## What the shop sees

| License state | Selling / stock changes | Reports, reprints, exports, backups |
| --- | --- | --- |
| valid | yes (banner 14 days before the end) | yes |
| grace (7 days after the end) | yes, with a banner | yes |
| expired, missing, other PC, not genuine | **paused** | **yes — records are never locked** |
