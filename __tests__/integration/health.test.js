const request = require('supertest');
jest.mock('../../src/cron', () => ({}));
jest.mock('../../src/routes', () => jest.fn());
jest.mock('../../src/swagger/swagger', () => jest.fn());
jest.mock('../../src/roles/role.service', () => ({seedPagePermissions: async () => 0}));

const allowed = 'https://factory.example';
const previous = process.env.CORS_ORIGINS;
process.env.CORS_ORIGINS = `https://other.example, ${allowed}`;
const app = require('../../src/app');
afterAll(() => {
  if (previous === undefined) delete process.env.CORS_ORIGINS;
  else process.env.CORS_ORIGINS = previous;
});

describe('GET /health', () => {
  test('returns { ok: true }', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('allows an exact configured origin and credentials on preflight', async () => {
    const res = await request(app).options('/health').set('Origin', allowed)
      .set('Access-Control-Request-Method', 'GET');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(allowed);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  test.each(['options', 'get'])('a forbidden %s is a 403 without access headers', async method => {
    const res = await request(app)[method]('/health').set('Origin', allowed + '.invalid');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({status:'error', message:'Not allowed by CORS'});
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
