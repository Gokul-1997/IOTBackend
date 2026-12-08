const { effectivePlantId } = require('../lib/plant-scope');
const express    = require('express');
const router     = express.Router();
const access = require('../middleware/access.middleware');
const auth = require('../middleware/auth.middleware');
const svc        = require('./charts.service');
const timeline   = require('../dashboard/timeline.service');
const heavy      = require('../middleware/heavy.middleware');

/* GET /api/charts/meta */
router.get('/meta', auth, async (req, res, next) => {
  try {
    const data = await svc.getMeta(effectivePlantId(req.user), req.user.company_id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/* GET /api/charts/data?machine_id=&shift_id=&date= */
router.get('/data', auth, access.any('page:charts:view', 'page:dashboard:live:view'), async (req, res, next) => {
  try {
    const { machine_id, shift_id, date } = req.query;
    const today = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).toISOString().split('T')[0];

    const data = await svc.getChartData({
      plantId:   effectivePlantId(req.user),
      companyId: req.user.company_id,
      machineId: machine_id || null,
      shiftId:   shift_id   || null,
      date:      date       || today
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/* GET /api/charts/timeline?machine_id=&date=&shift_id=
   The machine page's Shift Timeline for one shift as it ran on a date, or for
   the whole day when no shift is given — with the jobs that ran and the parts
   each made. Reads a day of samples, so it waits its turn with other heavy
   reads. */
router.get('/timeline', auth, access.any('page:charts:view', 'page:dashboard:live:view'), heavy, async (req, res, next) => {
  try {
    const { machine_id, date, shift_id } = req.query;
    if (!machine_id) return res.status(400).json({ success: false, message: 'machine_id required' });
    const data = await timeline.historyTimeline({
      machineId: machine_id, companyId: req.user.company_id, date: date || undefined, shiftId: shift_id
    });
    if (!data) return res.status(404).json({ success: false, message: 'Machine not found' });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/* GET /api/charts/parts?machine_id=&shift_start_epoch= */
router.get('/parts', auth, access.any('page:charts:view', 'page:dashboard:live:view'), heavy, async (req, res, next) => {
  try {
    const { machine_id, shift_start_epoch, shift_end_epoch, max_parts } = req.query;
    if (!machine_id) return res.status(400).json({ success: false, message: 'machine_id required' });

    const result = await svc.getPartTiming({
      companyId:       req.user.company_id,
      machineId:       machine_id,
      shiftStartEpoch: shift_start_epoch || Math.floor(Date.now() / 1000) - 28800, // default 8h ago
      shiftEndEpoch:   shift_end_epoch   || null,
      maxParts:        max_parts         ? Number(max_parts) : null
    });

    // Keep data as a plain array so res.data stays array-compatible.
    // Totals go at the response root level.
    res.json({
      success:      true,
      data:         result.parts,
      totalRunMin:  result.totalRunMin,
      totalIdleMin: result.totalIdleMin
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
