const nodemailer = require('nodemailer');
const { smtpSettings } = require('./settings');
require('dotenv').config();

let connection;

function getConnection() {
  if (!connection) {
    const { host, port, user, pass, from } = smtpSettings();
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port === 587,
      auth: { user, pass }
    });
    connection = { transporter, from };
  }
  return connection;
}

async function sendEmail({ to, subject, html, text, attachments = [] }) {
  try {
    const { transporter, from } = getConnection();
    const mailOptions = {
      from: { name: 'STM Mexa IoT', address: from },
      to,
      subject,
      html,
      text,
      attachments
    };

    const info = await transporter.sendMail(mailOptions);
    console.log(`✅ Email sent to ${to}: ${info.response}`);
    return info.response;
  } catch (error) {
    console.error(`❌ Failed to send email to ${to}:`, error.message);
    throw error;
  }
}


async function sendBulkEmails({ recipients = [], subject, html, text, attachments = [] }) {
  return Promise.all(
    recipients.map(async (email) => {
      try {
        const response = await sendEmail({ to: email, subject, html, text, attachments });
        return { email, status: 'fulfilled', response };
      } catch (error) {
        return { email, status: 'rejected', error: error.message };
      }
    })
  );
}

/** Sign in to the mail server without sending anything (scripts/email-check.js). */
async function verify() {
  return getConnection().transporter.verify();
}

module.exports = {
  sendEmail,
  sendBulkEmails,
  verify
};
