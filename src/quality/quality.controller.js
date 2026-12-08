const {
  getQualityDashboardService,
  upsertQualityEntryService
} = require("./quality.service");

const getQualityDashboard = async (req, res) => {
  try {
    const { machine_id, shift_id, date } = req.query;

    if (!machine_id || !shift_id || !date) {
      return res.status(400).json({
        success: false,
        message: "Missing required filters: machine_id, shift_id, date"
      });
    }

    const data = await getQualityDashboardService({ company_id: req.user.company_id, machine_id, shift_id, date });

    return res.json({ success: true, data });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    console.error("Quality Dashboard Error:", error);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

const upsertQualityEntry = async (req, res) => {
  try {
    const { machine_id, shift_id, date, kind, lines, reject_qty, rework_qty, rejection_reason, rework_reason } = req.body;

    if (!machine_id || !shift_id || !date) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields: machine_id, shift_id, date"
      });
    }

    const result = await upsertQualityEntryService({
      company_id: req.user.company_id,
      machine_id,
      shift_id,
      date,
      // REJECT or REWORK: only that kind's lines are replaced (the two dialogs)
      kind,
      lines,
      reject_qty: reject_qty || 0,
      rework_qty: rework_qty || 0,
      rejection_reason,
      rework_reason,
      user_id: req.user?.id || null
    });

    return res.json({ success: true, ...result });
  } catch (error) {
    console.error("Quality Entry Error:", error);
    const status = error.status || 500;
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Internal Server Error" : error.message
    });
  }
};

module.exports = {
  getQualityDashboard,
  upsertQualityEntry
};
