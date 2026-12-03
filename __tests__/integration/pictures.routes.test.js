/*
 * Operator photos and the company's picture (3 Dec 2026, the user: "operator
 * photo needs to be in the software", "profile picture of the customer
 * company").
 *
 * Kept as machine photos are (local-media.routes.test.js): a new UUID file in
 * the company's folder for its kind, catalogued with owner, type, size and
 * checksum, read only through the authorised file route — with no plant, as
 * operators and the company are company-wide. An operator photo is added by
 * whoever may add or edit operators and seen by those who work with
 * operators; the company picture is set by its company admin and seen by
 * everyone of the company (it is in every page's header).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iot-pictures-'));
process.env.STORAGE_ROOT = root;
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
let mockUser;
jest.mock('../../src/middleware/auth.middleware', () => (req, res, next) => {
  if (!mockUser) return res.status(401).json({ message: 'Sign in required' });
  req.user = mockUser;
  next();
});
const express = require('express');
const request = require('supertest');
const { mockDb, resetDb } = require('../helpers/mockDb');
const redis = require('../../src/redis');
const media = require('../../src/files/media.service');
const app = express();
app.use(express.json());
app.use('/api/upload', require('../../src/upload/upload.routes'));
app.use('/api/files', require('../../src/files/media.routes'));
app.use('/api/companies', require('../../src/companies/company.routes'));
app.use(require('../../src/middleware/error.middleware'));
const response = (...rows) => ({ rows, rowCount: rows.length });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9kAAAAASUVORK5CYII=', 'base64');
const uuid = '6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44';
const filename = `${uuid}.png`;
const asset = (kind, patch = {}) => ({ id: uuid, company_id: 4, plant_id: null, purpose: media.KINDS[kind],
  storage_key: `company-4/images/${kind}/${filename}`, filename, mime_type: 'image/png', size_bytes: PNG.length,
  sha256: crypto.createHash('sha256').update(PNG).digest('hex'), uploaded_by: 2, ...patch });
const ENGINEER = { id: 2, company_id: 4, plant_id: null, roles: ['SUPERVISOR'], permissions: ['page:operators:create', 'page:operators:view'] };
const ADMIN = { id: 1, company_id: 4, plant_id: null, roles: ['COMPANY_ADMIN'], permissions: [] };

beforeEach(async () => {
  resetDb();
  mockUser = ENGINEER;
  await redis.set('company_grants:4', '[]');
  fs.rmSync(path.join(root, 'company-4'), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('an operator photo', () => {
  test('saved as its own file in the company’s operators folder, catalogued without a plant; the answer is its reference', async () => {
    const res = await request(app).post('/api/upload/operators').attach('file', PNG, { filename: '../me.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.fileUrl).toMatch(/^\/api\/files\/companies\/4\/images\/operators\/[0-9a-f-]{36}\.png$/);
    const name = res.body.fileUrl.split('/').pop();
    expect(fs.readFileSync(path.join(root, 'company-4/images/operators', name))).toEqual(PNG);
    const insert = mockDb.calls().find(c => /INSERT INTO media_assets/.test(c.text));
    expect(insert.params.slice(1, 5)).toEqual([4, null, 'operator-photos', `company-4/images/operators/${name}`]);
  });

  test('someone who may not add or edit operators cannot upload one', async () => {
    mockUser = { ...ENGINEER, permissions: ['page:operators:view'] };
    const res = await request(app).post('/api/upload/operators').attach('file', PNG, { filename: 'me.png', contentType: 'image/png' });
    expect(res.status).toBe(403);
    expect(fs.existsSync(path.join(root, 'company-4/images/operators'))).toBe(false);
  });

  test('read by those who work with operators, through the authorised route; not by others, nor another company', async () => {
    fs.mkdirSync(path.join(root, 'company-4/images/operators'), { recursive: true });
    fs.writeFileSync(path.join(root, 'company-4/images/operators', filename), PNG);
    mockDb.queueResponse(response(asset('operators')));
    const ok = await request(app).get(`/api/files/companies/4/images/operators/${filename}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-cache');
    expect(mockDb.calls().find(c => /FROM media_assets/.test(c.text)).params).toEqual([4, filename, 'operator-photos']);

    mockUser = { ...ENGINEER, permissions: ['page:machines:view'] };
    expect((await request(app).get(`/api/files/companies/4/images/operators/${filename}`)).status).toBe(403);
    mockUser = { ...ENGINEER, company_id: 5 };
    expect((await request(app).get(`/api/files/companies/4/images/operators/${filename}`)).status).toBe(404);
  });

  test('a kind of picture the API does not keep is not found, and nothing is opened', async () => {
    const res = await request(app).get(`/api/files/companies/4/images/secrets/${filename}`);
    expect(res.status).toBe(404);
    expect(mockDb.calls()).toEqual([]);
  });

  test('its reference on the operator: this company’s operator photo, the one already there, or none — nothing else', async () => {
    const photo = media.fileUrl(4, filename, 'operators');
    mockDb.queueResponse(response(asset('operators')));
    await expect(media.validatePictureReference({ user: ENGINEER, imageUrl: photo, kind: 'operators' })).resolves.toBe(photo);
    await expect(media.validatePictureReference({ user: ENGINEER, imageUrl: '', kind: 'operators' })).resolves.toBeNull();
    await expect(media.validatePictureReference({ user: ENGINEER, imageUrl: 'https://x.test/a.png', kind: 'operators', existingUrl: 'https://x.test/a.png' }))
      .resolves.toBe('https://x.test/a.png');
    for (const wrong of [media.fileUrl(4, filename, 'machines'), media.fileUrl(4, filename, 'company'), 'https://evil.test/a.png', '/etc/passwd']) {
      await expect(media.validatePictureReference({ user: ENGINEER, imageUrl: wrong, kind: 'operators' })).rejects.toMatchObject({ status: 400 });
    }
    await expect(media.validatePictureReference({ user: ENGINEER, imageUrl: media.fileUrl(5, filename, 'operators'), kind: 'operators' }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe('the company’s picture', () => {
  test('uploaded by its company admin only', async () => {
    expect((await request(app).post('/api/upload/company').attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' })).status).toBe(403);
    mockUser = ADMIN;
    const res = await request(app).post('/api/upload/company').attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.fileUrl).toMatch(/^\/api\/files\/companies\/4\/images\/company\//);
  });

  test('seen by everyone of the company, whatever their permissions — it is in every page’s header', async () => {
    fs.mkdirSync(path.join(root, 'company-4/images/company'), { recursive: true });
    fs.writeFileSync(path.join(root, 'company-4/images/company', filename), PNG);
    mockUser = { id: 9, company_id: 4, roles: ['OPERATOR'], permissions: [] };
    mockDb.queueResponse(response(asset('company')));
    expect((await request(app).get(`/api/files/companies/4/images/company/${filename}`)).status).toBe(200);
  });

  test('set on the company by its admin: checked as this company’s picture, or cleared', async () => {
    mockUser = ADMIN;
    const logo = media.fileUrl(4, filename, 'company');
    mockDb.queueResponse(response({ logo_url: null }), response(asset('company')), response());
    const res = await request(app).put('/api/companies/me/picture').send({ logo_url: logo });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ logo_url: logo });
    expect(mockDb.calls().find(c => /UPDATE companies SET logo_url/.test(c.text)).params).toEqual([logo, 4]);

    resetDb();
    mockDb.queueResponse(response({ logo_url: logo }), response());
    expect((await request(app).put('/api/companies/me/picture').send({ logo_url: null })).body.data).toEqual({ logo_url: null });
  });

  test('someone not the company admin cannot set it; an operator photo cannot be made the company’s picture', async () => {
    expect((await request(app).put('/api/companies/me/picture').send({ logo_url: null })).status).toBe(403);
    mockUser = ADMIN;
    mockDb.queueResponse(response({ logo_url: null }));
    const res = await request(app).put('/api/companies/me/picture').send({ logo_url: media.fileUrl(4, filename, 'operators') });
    expect(res.status).toBe(400);
    expect(mockDb.calls().some(c => /UPDATE companies/.test(c.text))).toBe(false);
  });
});
