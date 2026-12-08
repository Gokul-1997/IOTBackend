const service = require('./hour-rate.service');

exports.list = async (req, res, next) => {
  try {
    res.json({ status: 'success', data: await service.listHourRates(req) });
  } catch (e) {
    next(e);
  }
};

exports.save = async (req, res, next) => {
  try {
    const data = await service.saveHourRates(req);
    res.json({ status: 'success', data, message: data.length === 1 ? 'Hour rate saved' : `${data.length} hour rates saved` });
  } catch (e) {
    next(e);
  }
};
