const express = require('express');
const ctrl = require('../controllers/authController');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.post('/login', ctrl.login);
router.post('/logout', requireAuth(), ctrl.logout);
router.post('/logout-all', requireAuth(), ctrl.logoutAll);
router.post('/refresh', requireAuth(), ctrl.refresh);
router.get('/me', requireAuth(), ctrl.me);
router.post('/change-password', requireAuth(), ctrl.changePassword);
router.put('/me/preferences', requireAuth(), ctrl.updatePreferences);

module.exports = router;
