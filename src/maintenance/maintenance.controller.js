const service = require('./maintenance.service');
const { denialFor } = require('../middleware/access.middleware');

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); }
  catch (e) { next(e); }
};

async function recurringAccess(user, action = 'view') {
  if (await denialFor(user, 'page:analytics-periodic:view')) return false;
  return action === 'view' || !(await denialFor(user, `page:analytics-periodic:${action}`));
}

exports.getSchedules = wrap(async (req, res) => {
  const recurring = await recurringAccess(req.user);
  const result = await service.getSchedules({ ...req.query, company_id: req.user.company_id, plant_id: req.plantScopeId, recurring });
  res.json({ success: true, ...result });
});
exports.createSchedule = wrap(async (req, res) => {
  const recurring = await recurringAccess(req.user, 'edit');
  const data = await service.createSchedule({
    ...req.body, company_id: req.user.company_id, plant_id: req.plantScopeId, created_by: req.user.id, recurring
  });
  res.status(201).json({ success: true, data });
});
exports.updateSchedule = wrap(async (req, res) => {
  const [editRecurring, stopRecurring] = await Promise.all([recurringAccess(req.user, 'edit'), recurringAccess(req.user, 'delete')]);
  const data = await service.updateSchedule(req.params.id, req.user.company_id, req.body, req.plantScopeId, { editRecurring, stopRecurring });
  res.json({ success: true, data });
});
exports.deleteSchedule = wrap(async (req, res) => {
  await service.deleteSchedule(req.params.id, req.user.company_id, req.plantScopeId, await recurringAccess(req.user, 'delete'));
  res.json({ success: true });
});
exports.getLogs        = wrap(async (req, res) => res.json({ success: true, ...(await service.getLogs({ ...req.query, company_id: req.user.company_id, plant_id: req.plantScopeId })) }));
exports.createLog      = wrap(async (req, res) => res.status(201).json({ success: true, data: await service.createLog({ ...req.body, company_id: req.user.company_id, plant_id: req.plantScopeId, logged_by: req.user.id }) }));
exports.getUpcoming = wrap(async (req, res) => {
  const data = await service.getUpcoming(req.user.company_id, req.query.days, req.plantScopeId, await recurringAccess(req.user));
  res.json({ success: true, data });
});
exports.getMTTR        = wrap(async (req, res) => res.json({ success: true, data: await service.getMTTR({ ...req.query, company_id: req.user.company_id, plant_id: req.plantScopeId }) }));
