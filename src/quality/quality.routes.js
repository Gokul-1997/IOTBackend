const express = require("express");
const router = express.Router();

const auth = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
const validate = require('../middleware/validate.middleware');
const controller = require('./quality.controller');

router.get("/", auth, access('page:quality:view'), controller.getQualityDashboard);
/* Recording rejects and rework changes the figures OEE is computed from, so
   it needs Quality → Edit. It had no check at all: SUPERVISOR, set up as
   Quality view-only, could change them. */
router.post("/entry", auth, access('page:quality:view'), access('page:quality:edit'), validate({
  machine_id:  { required: true, label: 'Machine' },
  shift_id:    { required: true, label: 'Shift' },
  date:        { required: true, label: 'Date' },
  reject_qty:  { type: 'number', min: 0, label: 'Reject quantity' },
  rework_qty:  { type: 'number', min: 0, label: 'Rework quantity' },
  // each reason with its own quantity: [{ kind: 'REJECT' | 'REWORK', qty, reason }]
  lines:       { type: 'array', label: 'Reason lines' }
}), controller.upsertQualityEntry);

module.exports = router;
