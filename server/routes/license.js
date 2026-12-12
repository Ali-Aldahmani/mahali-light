const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const licenseService = require('../licensing/licenseService');

const router = express.Router();

// Public: every screen shows the license banner, including the login page.
// Only the state and dates — nothing that identifies the PC.
router.get('/status', (_req, res) => {
  const s = licenseService.status();
  res.json({
    success: true,
    data: {
      required: s.required,
      state: s.state,
      writable: licenseService.writable(),
      plan: s.plan || null,
      expiresAt: s.expiresAt || null,
      updatesUntil: s.updatesUntil || null,
      daysLeft: s.daysLeft ?? null,
      graceDaysLeft: s.graceDaysLeft ?? null,
      warn: Boolean(s.warn),
    },
  });
});

router.use(requireAuth());

router.get('/', requirePermission('license.manage'), (_req, res) => {
  res.json({ success: true, data: licenseService.status() });
});

router.get('/request-code', requirePermission('license.manage'), async (_req, res, next) => {
  try {
    res.json({ success: true, data: { requestCode: await licenseService.requestCode() } });
  } catch (err) { next(err); }
});

router.post('/activate', requirePermission('license.manage'), async (req, res, next) => {
  try {
    const code = String(req.body?.code || '');
    if (!code.trim()) throw new AppError(ERROR_CODES.LICENSE_INVALID, 'Paste the license code you received.', { status: 400 });
    let s;
    try {
      s = await licenseService.activate(code);
    } catch (err) {
      throw new AppError(ERROR_CODES.LICENSE_INVALID, err.message, { status: 400, details: { licenseState: err.licenseState?.state } });
    }
    await require('../utils/activityLog').logActivity({
      entityType: 'license',
      entityId: null,
      action: 'license.activated',
      performedBy: req.user.id,
      newValue: { id: s.id, plan: s.plan, expiresAt: s.expiresAt, tills: s.tills },
    }).catch(() => {});
    res.json({ success: true, data: s });
  } catch (err) { next(err); }
});

module.exports = router;
