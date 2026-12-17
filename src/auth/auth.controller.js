const sendError = require('../utils/controller-error');
const service = require('./auth.service');

exports.login = async (req, res) => {
  try {
    const result = await service.login(req.body, req);
    res.json(result);
  } catch (e) {
    res.status(e.status || 503).json({
      success: false,
      message: e.status ? e.message : 'The server could not check your session just now. Try again in a moment.',
      ...(!e.status ? { code: 'AUTH_UNAVAILABLE' } : e.code ? { code: e.code } : {})
    });
  }
};

exports.refresh = async (req, res) => {
  try {
    const refreshToken =
      req.body?.refreshToken ||
      req.headers['x-refresh-token'];

    if (!refreshToken) {
      return res.status(401).json({ success: false, message: 'Refresh token required' });
    }

    const result = await service.refresh(refreshToken, req);
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(e.status || 503).json({
      success: false,
      message: e.status ? e.message : 'The server could not check your session just now. Try again in a moment.',
      ...(!e.status ? { code: 'AUTH_UNAVAILABLE' } : e.code ? { code: e.code } : {})
    });
  }
};

exports.logout = async (req, res) => {
  try {
    const refreshToken =
      req.body?.refreshToken ||
      req.headers['x-refresh-token'];

    if (refreshToken) {
      await service.logout(refreshToken);
    }

    res.json({ success: true });
  } catch {
    res.json({ success: true }); // safe logout
  }
};

exports.forgotPassword = async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email required' });
    }

    const { email: sentTo, delivery } = await service.sendResetLink(email);

    /* Say what happened, in words the person can act on (17 Dec 2026). */
    res.json({
      success: true,
      email: sentTo,
      delivery,
      message: delivery === 'slow'
        ? `A reset link is on its way to ${sentTo}, but the mail server is slow. If it has not arrived in 10 minutes, try again.`
        : `We sent a password reset link to ${sentTo}. It works for 15 minutes. If it is not in your inbox, check the spam folder.`
    });
  } catch (e) {
    // no account, turned off, company off, email not sent: each with its own answer
    if (e?.code && Number(e.status) >= 400 && Number(e.status) < 600) {
      return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    return sendError(e, req, res, { success: false });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;

    // the password's own rules are checked by the service, with a message that names what is missing
    if (!token || !password) {
      return res.status(400).json({
        success: false,
        message: 'Invalid token or password'
      });
    }

    await service.resetPassword(token, password);

    res.json({
      success: true,
      message: 'Password reset successful'
    });
  } catch (e) {
    return sendError(e, req, res, { success: false });
  }
};

exports.getMyProfile = async (req, res) => {
  try {
    const profile = await service.getMyProfile(req.user.id);
    res.json({ success: true, data: profile });
  } catch (e) {
    return sendError(e, req, res, { success: false });
  }
};

exports.updateMyProfile = async (req, res) => {
  try {
    const profile = await service.updateMyProfile(req.user.id, req.body || {});
    res.json({ success: true, data: profile });
  } catch (e) {
    return sendError(e, req, res, { success: false });
  }
};

exports.changeMyPassword = async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    await service.changeMyPassword(req.user.id, current_password, new_password);
    res.json({ success: true, message: 'Password changed' });
  } catch (e) {
    return sendError(e, req, res, { success: false });
  }
};
