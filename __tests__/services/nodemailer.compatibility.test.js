test.each([
  {
    host: 'smtppro.zoho.in', port: 465, user: 'noreply@stmmexa.com',
    from: 'noreply@stmmexa.com', secure: true
  },
  {
    host: 'smtppro.zoho.in', port: 587, user: 'smtp@example.test',
    from: 'noreply@stmmexa.com', secure: false
  },
  {
    host: '', port: 465, user: 'sender@gmail.com',
    from: 'sender@gmail.com', secure: true
  }
])('the shared mailer sends a real attachment using $user on port $port', async ({ host, port, user, from, secure }) => {
  jest.resetModules();
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  let delivered;
  const createTransport = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
    sendMail: async options => {
      delivered = await transport.sendMail(options);
      return { ...delivered, response: 'saved in memory' };
    }
  });
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    EMAIL_SMTP_HOST: host, EMAIL_SMTP_PORT: String(port),
    EMAIL_USER: user, EMAIL_PASS: 'test-app-password', EMAIL_FROM: from
  });
  try {
    const { sendEmail } = require('../../src/utils/nodemailer');
    const response = await sendEmail({
      to: 'operator@example.test', subject: 'Production report',
      text: 'Sample production report',
      attachments: [{ filename: 'production.xlsx', content: Buffer.from('sample workbook bytes') }]
    });
    expect(response).toBe('saved in memory');
    expect(createTransport).toHaveBeenCalledWith({
      host: host || 'smtp.gmail.com', port, secure, requireTLS: !secure,
      auth: { user, pass: 'test-app-password' }
    });
    expect(delivered.envelope).toEqual({ from, to: ['operator@example.test'] });
    expect(delivered.message.toString()).toContain(`From: STM Mexa IoT <${from}>`);
    expect(delivered.message.toString()).toContain('filename=production.xlsx');
    expect(delivered.message.toString()).toContain(Buffer.from('sample workbook bytes').toString('base64'));
  } finally {
    createTransport.mockRestore();
    env.restore();
  }
});
