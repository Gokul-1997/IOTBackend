const express = require('express');
const router = express.Router();

const auth = require('../middleware/auth.middleware');
const access = require('../middleware/access.middleware');
const audited = require('../middleware/audit.middleware');
const controller = require('./hour-rate.controller');

/* Master → Machine Hour Rates (8 Dec 2026): a page and a permission of its
   own, apart from Energy, so S&T can give a company either one without the
   other. The rates price lost time on the Downtime and OEE screens. */
router.get('/', auth, access('page:hour-rates:view'), controller.list);
router.put('/', auth, audited('hour_rate'), access('page:hour-rates:edit'), controller.save);

module.exports = router;
