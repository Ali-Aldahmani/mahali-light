const express = require('express');
const ctrl = require('../controllers/errorLogsController');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');

const router = express.Router();
router.use(requireAuth());

// Any signed-in user's screen may report its own crash (rate-limited).
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const clientErrorLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?.id ? `u:${req.user.id}` : ipKeyGenerator(req.ip || '')),
  handler: (_req, res) => res.status(429).json({ success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many error reports.' } }),
});
router.post('/client', clientErrorLimiter, ctrl.ingestClient);

router.use(requirePermission('errors.view_all'));
router.get('/diagnostics', ctrl.exportDiagnostics);

router.get('/', ctrl.list);
router.delete('/cleanup', requirePermission('errors.resolve'), ctrl.cleanup);
router.get('/:id', ctrl.getOne);
router.put('/:id/resolve', requirePermission('errors.resolve'), ctrl.resolve);

module.exports = router;
