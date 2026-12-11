const router = require('express').Router();
const ctrl   = require('./report.controller');
const auth   = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
/* report data and files: a few at a time per company (see the middleware) */
const heavy  = require('../middleware/heavy.middleware');

const reportsView = access('page:reports:view');
const viewers = [auth, reportsView];
const reportFilters = [auth, access.any(
  'page:reports:view', 'page:quality-report:view', 'page:oee-hourly-report:view', 'page:shift-oee-report:view'
)];
const qualityView = access('page:quality-report:view');
const hourlyView = access('page:oee-hourly-report:view');
const shiftView = access('page:shift-oee-report:view');
const columnViews = new Map([['quality', qualityView], ['oee-hourly', hourlyView], ['shift-oee', shiftView]]);

/* ── Dropdowns ── */
router.get('/machines',         ...reportFilters, ctrl.getMachines);
router.get('/shifts',           ...reportFilters, ctrl.getShifts);
router.get('/operators',        ...reportFilters, ctrl.getOperators);

/* ── JSON data (in-page preview) ── */
router.get('/production-data',  ...viewers, heavy, ctrl.productionData);
router.get('/quality-data',     auth, qualityView, heavy, ctrl.qualityData);
router.get('/oee-hourly-data',  auth, hourlyView, heavy, ctrl.oeeHourlyData);
router.get('/shift-oee-data',   auth, shiftView, heavy, ctrl.shiftOeeData);

/* ── Column definitions ── */
router.get('/columns', auth, (req, res, next) =>
  (columnViews.get(req.query.type) ?? reportsView)(req, res, next), ctrl.getColumns);

/* ── Downloads: ?format=xlsx|csv; a large report is emailed instead (report.mailer.js) ── */
router.get('/hourly-oee',       auth, hourlyView, access('page:oee-hourly-report:export'), heavy, ctrl.hourlyOeeExcel);
router.get('/shift-oee',        auth, shiftView, access('page:shift-oee-report:export'), heavy, ctrl.shiftOeeExcel);
router.get('/production',       ...viewers, access('page:reports:export'), heavy, ctrl.productionExcel);
router.get('/quality',          auth, qualityView, access('page:quality-report:export'), heavy, ctrl.qualityExcel);

module.exports = router;
