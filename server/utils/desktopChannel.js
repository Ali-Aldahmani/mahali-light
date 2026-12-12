'use strict';

// Private channel between the desktop app (Electron main process) and this
// API when it runs in a utilityProcess. No HTTP, no token: only the parent
// process can send these. Used by the updater (plan §3.3, F-UPD-04): an
// update installs only when no cash drawer is open (or the manager agrees),
// after a backup, with the shop told first.

const { query } = require('../db/postgres');
const maintenanceMode = require('../backup/maintenanceMode');
const licenseService = require('../licensing/licenseService');
const { updatesAllowed } = require('../licensing/format');

const actions = {
  async 'update-preflight'({ releaseDate }) {
    const { rows } = await query(`SELECT COUNT(*)::int AS n FROM cash_drawer_sessions WHERE status = 'open' AND closed_at IS NULL`);
    const lic = licenseService.status();
    let allowed = true;
    if (lic.required) {
      allowed = (lic.state === 'valid' || lic.state === 'grace')
        && updatesAllowed({ expiresAt: lic.expiresAt, updatesUntil: lic.updatesUntil }, releaseDate || new Date());
    }
    return { openDrawers: rows[0].n, updatesAllowed: allowed, licenseState: lic.state, updatesUntil: lic.updatesUntil || lic.expiresAt || null };
  },

  async 'pre-update-backup'() {
    const backupService = require('../backup/backupService');
    const result = await backupService.runBackup({ type: 'full', triggeredBy: 'scheduled', scheduleKey: 'pre-update' });
    return { status: result.status, jobNumber: result.jobNumber };
  },

  async maintenance({ on, message }) {
    if (on) maintenanceMode.enable(String(message || 'Updating Bytecra POS. Please wait a minute.'));
    else maintenanceMode.disable();
    return maintenanceMode.status();
  },
};

// While maintenance is on, every till's requests get the 503 maintenance
// answer with this message, and the screens show it.
function attach({ parentPort = process.parentPort, onShutdown } = {}) {
  if (!parentPort) return false;
  parentPort.on('message', async (e) => {
    const msg = e?.data || {};
    if (msg.type === 'shutdown') { onShutdown?.(); return; }
    if (msg.type !== 'request' || !actions[msg.action]) return;
    try {
      const result = await actions[msg.action](msg.payload || {});
      parentPort.postMessage({ type: 'reply', id: msg.id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ type: 'reply', id: msg.id, ok: false, error: err.message });
    }
  });
  return true;
}

module.exports = { attach, actions };
