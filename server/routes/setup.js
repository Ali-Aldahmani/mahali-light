const express = require('express');
const ctrl = require('../controllers/setupController');

const router = express.Router();

router.get('/status', ctrl.status);
router.post('/verify-code', ctrl.verifyCode);
router.post('/complete', ctrl.complete);
router.get('/ping', ctrl.testConnection);
// First-run import of an existing installation's backup (setup code required).
router.post('/import', ctrl.importCheck);
router.post('/import/:uploadId', express.json(), ctrl.importConfirm);
router.delete('/import/:uploadId', ctrl.importCancel);

module.exports = router;
