# Moving a shop to the desktop app (or to a new server PC)

This is the cut-over from the Docker version to the Bytecra POS desktop app, and
also how to move a desktop shop to a new server PC. The shop's data travels as
one **full backup file**; the new server imports it in its first-run wizard.

Plan the move for after closing time: the POS is stopped from step 2 until
step 5. Keep the old server untouched until the new one has run a full day;
it is your rollback.

## Before you start

- The new server PC: Windows 10/11 64-bit, a fixed IP address on the shop
  network (router DHCP reservation), and a **license** for that PC
  (the app shows its request code on first start; see [LICENSING.md](LICENSING.md)).
- Encrypted backups: an encrypted backup can only be opened with the old
  installation's backup key (Docker: the `MAHALI_BACKUP_SECRET` line in the
  server's `.env`; the desktop app keeps its key hidden). The simplest way is
  to turn encryption **off** for the final backup (step 1).
- A USB stick, or a shared folder both PCs can reach.

## 1. Make a final full backup on the old server

1. Ask everyone to finish their sales and close their cash drawers.
2. Settings → Backup → Settings: if **Encrypt backup archives** is on, turn
   it off and save (turn it back on afterwards on the new server).
3. Settings → Backup → Status → **Run manual backup** → **Full backup**.
   Wait for it to complete.
4. Settings → Backup → History → **Download backup archive** on that backup,
   and copy the file (`…tar.gz`) to the USB stick.

From here on, do not sell on the old server: anything sold after this backup
will not be in the new one.

## 2. Install the desktop app on the new server PC

1. Run `BytecraPOS-Setup-<version>.exe` (needs an administrator).
2. Choose **This PC is the Server**.
3. Activate the license (request code → license code).
4. The setup wizard opens with the **setup code** already filled in.

## 3. Import the backup

1. In the wizard, click **Import from an existing installation (backup file)**.
2. Choose the backup file. If it is encrypted, enter the old installation's
   backup key (giving the key also verifies the file's signature).
3. Read the check result:
   - **Rejected**: nothing was changed. The reason says why (not a backup file,
     damaged, altered after it was made, from a newer app version: update this
     PC first).
   - **Warnings**, for example "its signature cannot be checked here" (a
     backup from another installation without its key) or "made by an older
     version without a manifest" (a Docker install from before v1.13). Tick
     the box if the file is the one you just made.
4. Type **RESTORE** and confirm. The app restores the data, restarts its
   server part (and upgrades the database if the backup came from an older
   version), then shows **Your shop is imported**.
5. Sign in with the **old** usernames and passwords. Check the last invoice
   number, today's sales, stock of a few products, and that product images show.

The import works only while the wizard is open (setup not finished) and only
with the setup code. Once a shop is set up, restore from
Settings → Backup → History → **Restore from a file** (Admin).

## 4. Connect the tills

The server PC must be on and running Bytecra POS. On each till:
1. Install `BytecraPOS-Setup-<version>.exe` and choose **This PC is a Till**
   (tills do not need a license).
2. The till finds the server PC on the shop network by itself: click it.
3. On the server PC, right-click the Bytecra POS icon near the clock →
   **Connect a till…**. It shows a 6-digit pairing code. Continue on the till
   only if it shows the same code.
4. Printers: check the receipt printer under Settings → Printers on that till.

If the till finds nothing (both PCs must be on the same network, set to
**Private** in Windows), open "Enter the server address yourself" on the till
and type an address from the **Connect a till…** window.

If the router later gives the server PC a new address, the tills find it
again by themselves (they only accept the server they were paired with).

Tills that used the Docker version through a browser: remove the old browser
shortcut so nobody sells on the old server by mistake.

## 5. Retire the old server

After one full trading day on the new server:

- Docker: `docker compose down` on the old PC (keep the `pgdata` volume and the
  backups folder for a month; `docker compose down -v` deletes the data).
- Old desktop server: uninstall and answer **No** to "delete data", or keep it
  switched off for a month.

The old server's license stays bound to the old PC. To move a license to the new
PC, contact the vendor with both request codes.

## If something goes wrong

- Import rejected: fix what the reason says, or make the backup again.
- The new server misbehaves after import: Admin → Error logs →
  **Export diagnostics**, send the zip to the vendor, and keep selling on the old
  server (it has not changed) until it is solved.
