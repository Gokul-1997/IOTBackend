const express = require('express');
const router = express.Router();

const access = require('../middleware/access.middleware');
const auth = require('../middleware/auth.middleware');
const permit = require('../middleware/permission.middleware');
const validate = require('../middleware/validate.middleware');
const audited = require('../middleware/audit.middleware');
const controller = require('./machine.controller');
const { EDITABLE } = require('./machine.service');

/* The hour rate belongs to Master → Machine Hour Rates (8 Dec 2026), which
   S&T gives a company apart from Machines: the machine form keeps the rate
   only for whoever may change it there. A form from before that, sending the
   rate with everything else, still saves the rest; a change of the rate
   alone is refused, so it is never silently lost. */
const hourRateAccess = async (req, res, next) => {
  try {
    if (!req.body || typeof req.body !== 'object' || !('hour_rate' in req.body)) return next();
    if (!(await access.denialFor(req.user, 'page:hour-rates:edit'))) return next();
    const others = EDITABLE.filter(key => key !== 'hour_rate' && req.body[key] !== undefined);
    if (req.method === 'PUT' && !others.length) {
      return res.status(403).json({
        message: 'Hour rates are set on Master → Machine Hour Rates, which this account cannot change.',
        code: 'PERMISSION_DENIED', required: 'page:hour-rates:edit'
      });
    }
    delete req.body.hour_rate;
    next();
  } catch (err) {
    next(err);
  }
};

// ADMIN – create machine (audited: its program path is where the gateway writes programs)
router.post('/', auth, audited('machine'), access('page:machines:create'), hourRateAccess, validate({
  machine_serial_no: { required: true, maxLength: 100, label: 'Machine serial number' }
}), controller.createMachine);

// ALL USERS – view machines
router.get('/', auth, permit('machine.view'), controller.getMachines);

router.put('/:id', auth, audited('machine'), access('page:machines:edit'), hourRateAccess, controller.updateMachine);

// ADMIN – enable / disable machine
router.patch('/:id/status', auth, access('page:machines:edit'), controller.toggleMachineStatus);

// ADMIN – regenerate API key
router.post('/:id/regenerate-key', auth, access('page:machines:edit'), controller.regenerateApiKey);

// ADMIN – delete machine
router.delete('/:id', auth, access('page:machines:delete'), controller.deleteMachine);

// ADMIN – edit machine


module.exports = router;
