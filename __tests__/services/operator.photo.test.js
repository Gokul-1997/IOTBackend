/*
 * An operator's photo on the operator (3 Dec 2026, the user: "operator photo
 * needs to be in the software"): the reference of a photo uploaded with this
 * company's account (pictures.routes.test.js), checked before it is saved;
 * kept when unchanged, cleared with null; returned by the list and the record.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const service = require('../../src/operators/operator.service');
const media = require('../../src/files/media.service');

const photo = media.fileUrl(4, '6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png', 'operators');
const catalogued = { rows: [{ id: 'x', company_id: 4, purpose: 'operator-photos', filename: '6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png',
  storage_key: 'company-4/images/operators/6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png', mime_type: 'image/png' }], rowCount: 1 };
const base = { operator_code: 'OP-1', operator_name: 'Saran', shift_id: 10 };
beforeEach(resetDb);

test('a new operator’s photo is checked as this company’s operator photo, then saved with the operator', async () => {
  mockDb.queueResponse(catalogued, {}, { rows: [{ id: 7 }] });
  await service.create({ ...base, photo_url: photo }, null, 4);
  expect(mockDb.calls()[0].params).toEqual([4, '6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png', 'operator-photos']);
  const insert = mockDb.calls().find(c => /INSERT INTO operators\s/.test(c.text));
  expect(insert.text).toMatch(/skill_level, photo_url, phone_number, date_of_birth/);
  expect(insert.params[4]).toBe(photo);
});

test('a photo that is not this company’s operator photo is refused before anything is written', async () => {
  await expect(service.create({ ...base, photo_url: 'https://evil.test/me.png' }, null, 4)).rejects.toMatchObject({ status: 400 });
  expect(mockDb.connect).not.toHaveBeenCalled();
});

test('editing: a new photo is checked, the same one kept, null clears it — and no photo field leaves it alone', async () => {
  mockDb.queueResponse({ rows: [{ photo_url: null }] }, catalogued);
  await service.update(7, { photo_url: photo }, null, 4);
  let update = mockDb.calls().find(c => /UPDATE operators/.test(c.text));
  expect(update.text).toMatch(/photo_url = \$1/);
  expect(update.params).toEqual([photo, 7, 4]);

  resetDb();
  mockDb.queueResponse({ rows: [{ photo_url: photo }] });
  await service.update(7, { photo_url: null }, null, 4);
  update = mockDb.calls().find(c => /UPDATE operators/.test(c.text));
  expect(update.params).toEqual([null, 7, 4]);

  resetDb();
  await service.update(7, { operator_name: 'Saran K' }, null, 4);
  expect(mockDb.calls().some(c => /photo_url/.test(c.text))).toBe(false);
});

test('the list and the record carry the photo', async () => {
  mockDb.queueResponse({ rows: [{ total: '0' }] }, { rows: [] });
  await service.list(null, {}, 4);
  expect(mockDb.calls().find(c => /current_machines/.test(c.text)).text).toMatch(/o\.photo_url/);
  resetDb();
  mockDb.queueResponse({ rows: [{ id: 7, photo_url: photo }], rowCount: 1 }, { rows: [] }, { rows: [] });
  expect((await service.getById(7, null, 4)).data.photo_url).toBe(photo);
});
