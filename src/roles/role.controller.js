const sendError = require('../utils/controller-error');
const svc = require('./role.service');

function roleActor(req) {
  if (!req.user.is_snt_super || req.query?.company_id === undefined) return req.user;
  const companyId = Number(req.query.company_id);
  if (!/^[1-9]\d*$/.test(String(req.query.company_id)) || !Number.isSafeInteger(companyId) || companyId > 2147483647) {
    throw { status: 400, message: 'Select a valid company' };
  }
  req.auditCompanyId = companyId;
  return { ...req.user, company_id: companyId, manage_company_roles: true };
}

exports.seedPages = async (req, res) => {
  try {
    res.json(await svc.seedPagePermissions());
  } catch (err) {
    return sendError(err, req, res);
  }
};

/* Only the named fields are passed on. The whole body used to be spread
   into the service, which let a caller set is_system and company_id. */
exports.create = async (req, res) => {
  try {
    const { role_name, description, permission_ids } = req.body || {};
    res.status(201).json(await svc.create({ role_name, description, permission_ids }, roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.copy = async (req, res) => {
  try {
    const { role_name, description } = req.body || {};
    res.status(201).json(await svc.copy(Number(req.params.id), { role_name, description }, roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.list = async (req, res) => {
  try {
    res.json(await svc.list(roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.getById = async (req, res) => {
  try {
    res.json(await svc.getById(req.params.id, roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.update = async (req, res) => {
  try {
    const { role_name, description } = req.body || {};
    res.json(await svc.update(req.params.id, { role_name, description }, roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.listPermissions = async (req, res) => {
  try {
    res.json(await svc.listPermissions(roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.assignPermissions = async (req, res) => {
  try {
    await svc.assignPermissions(req.params.id, req.body.permission_ids, roleActor(req));
    res.json({ success: true });
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.remove = async (req, res) => {
  try {
    await svc.remove(req.params.id, roleActor(req));
    res.json({ success: true });
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.assign = async (req, res) => {
  try {
    await svc.assign(req.params.id, req.body.role_ids, roleActor(req));
    res.json({ success: true });
  } catch (err) {
    return sendError(err, req, res);
  }
};

exports.members = async (req, res) => {
  try {
    res.json(await svc.listMembers(roleActor(req)));
  } catch (err) {
    return sendError(err, req, res);
  }
};
