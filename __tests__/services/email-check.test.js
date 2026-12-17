const { main, optionsOf } = require('../../scripts/email-check');

let out;
beforeEach(() => { out = []; jest.spyOn(console, 'log').mockImplementation(line => out.push(String(line))); });
afterEach(() => jest.restoreAllMocks());
const text = () => out.join('\n');
const env = (extra = {}) => ({
  EMAIL_SMTP_HOST: 'smtppro.zoho.in',
  EMAIL_USER: 'noreply@stmmexa.com',
  EMAIL_PASS: 'test-app-password',
  ...extra
});

test('missing settings say which two lines .env needs', async () => {
  expect(await main({ env: {}, mailer: () => { throw new Error('not reached'); } })).toBe(1);
  expect(text()).toMatch(/EMAIL_USER and EMAIL_PASS must both be set/);
});

test('rejected SMTP login explains the app password and redacts the secret', async () => {
  const refused = Object.assign(new Error('Invalid login: 535 authentication rejected for test-app-password'), { code: 'EAUTH' });
  const code = await main({ env: env(), mailer: () => ({ verify: async () => { throw refused; } }) });
  expect(code).toBe(1);
  expect(text()).toMatch(/SMTP authentication was rejected.*app password/);
  expect(text()).not.toContain('test-app-password');
});

test('an unreachable mail server is told apart from a refused password', async () => {
  const blocked = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
  expect(await main({ env: env({ EMAIL_SMTP_PORT: '587' }), mailer: () => ({ verify: async () => { throw blocked; } }) })).toBe(1);
  expect(text()).toMatch(/could not be reached .*smtppro\.zoho\.in, port 587/);
  expect(text()).not.toMatch(/app password/);
});

test('a working sign-in says OK; --to also sends one test email', async () => {
  const sent = [];
  const mailer = () => ({ verify: async () => true, sendEmail: async m => { sent.push(m); return '250 OK'; } });
  expect(await main({ env: env(), mailer, ...optionsOf(['--to', 'me@example.com']) })).toBe(0);
  expect(text()).toMatch(/OK: the mail server accepted the sign-in/);
  expect(text()).toMatch(/From address: noreply@stmmexa\.com/);
  expect(sent).toEqual([expect.objectContaining({ to: 'me@example.com', subject: 'STM MEXA — test email' })]);
});
