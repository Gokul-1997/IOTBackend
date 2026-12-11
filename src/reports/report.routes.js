const router = require('express').Router();
const ctrl   = require('./report.controller');
const auth   = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
/* report data and files: a few at a time per company (see the middleware) */
const heavy  = require('../middleware/heavy.middleware');

const reportsView = access('page:reports:view');
const viewers = [auth, reportsView];
const reportFilters = [auth, access.any('page:reports:view', 'page:quality-report:view')];
const qualityView = access('page:quality-report:view');
const exporters = [auth, access('page:reports:export')];

/* ── Dropdowns ── */
router.get('/machines',         ...reportFilters, ctrl.getMachines);
router.get('/shifts',           ...reportFilters, ctrl.getShifts);
router.get('/operators',        ...reportFilters, ctrl.getOperators);

/* ── JSON data (in-page preview) ── */
router.get('/production-data',  ...viewers, heavy, ctrl.productionData);
router.get('/quality-data',     auth, qualityView, heavy, ctrl.qualityData);
router.get('/oee-hourly-data',  ...viewers, heavy, ctrl.oeeHourlyData);
router.get('/shift-oee-data',   ...viewers, heavy, ctrl.shiftOeeData);

/* ── Column definitions ── */
router.get('/columns', auth, (req, res, next) =>
  (req.query.type === 'quality' ? qualityView : reportsView)(req, res, next), ctrl.getColumns);

/* ── Downloads: ?format=xlsx|csv; a large report is emailed instead (report.mailer.js) ── */
router.get('/hourly-oee',       ...exporters, heavy, ctrl.hourlyOeeExcel);
router.get('/shift-oee',        ...exporters, heavy, ctrl.shiftOeeExcel);
router.get('/production',       ...exporters, heavy, ctrl.productionExcel);
router.get('/quality',          auth, qualityView, access('page:quality-report:export'), heavy, ctrl.qualityExcel);

module.exports = router;
