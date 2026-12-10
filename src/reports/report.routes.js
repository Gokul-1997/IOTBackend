const router = require('express').Router();
const ctrl   = require('./report.controller');
const auth   = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
/* report data and files: a few at a time per company (see the middleware) */
const heavy  = require('../middleware/heavy.middleware');

const viewers = [auth, access('page:reports:view')];
const qualityViewers = [auth, access.any('page:reports:view', 'page:quality:view')];
const exporters = [auth, access('page:reports:export')];

/* ── Dropdowns ── */
router.get('/machines',         ...qualityViewers, ctrl.getMachines);
router.get('/shifts',           ...qualityViewers, ctrl.getShifts);
router.get('/operators',        ...qualityViewers, ctrl.getOperators);

/* ── JSON data (in-page preview) ── */
router.get('/production-data',  ...viewers, heavy, ctrl.productionData);
router.get('/quality-data',     ...qualityViewers, heavy, ctrl.qualityData);
router.get('/oee-hourly-data',  ...viewers, heavy, ctrl.oeeHourlyData);
router.get('/shift-oee-data',   ...viewers, heavy, ctrl.shiftOeeData);

/* ── Column definitions ── */
router.get('/columns',          ...viewers, ctrl.getColumns);

/* ── Downloads: ?format=xlsx|csv; a large report is emailed instead (report.mailer.js) ── */
router.get('/hourly-oee',       ...exporters, heavy, ctrl.hourlyOeeExcel);
router.get('/shift-oee',        ...exporters, heavy, ctrl.shiftOeeExcel);
router.get('/production',       ...exporters, heavy, ctrl.productionExcel);
router.get('/quality',          ...exporters, heavy, ctrl.qualityExcel);

module.exports = router;
