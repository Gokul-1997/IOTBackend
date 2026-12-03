/*
 * scripts/image-sizes.js (3 Dec 2026): which pictures kept before photos were
 * made small in the browser are large, whose they are, and where to upload
 * them again. Read only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const { createStore } = require('../../src/files/local-storage');
const { report, optionsOf } = require('../../scripts/image-sizes');

function png(width, height) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8); ihdr.writeUInt32BE(height, 12); ihdr[16] = 8; ihdr[17] = 2;
  const iend = Buffer.alloc(12); iend.write('IEND', 4, 'ascii');
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ihdr, iend]);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iot-image-sizes-'));
const store = createStore(root);
const MACHINE_FILE = '80e8bcb4-c6f7-4f2e-a3aa-3d0a4f4a4cc1.png';
const OPERATOR_FILE = '6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png';

beforeAll(async () => {
  await store.ensureDirectory('company-4/images/machines');
  await store.write('company-4/images/machines', MACHINE_FILE, png(4032, 3024));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => resetDb());

const has = yes => ({ rows: yes ? [{ '?column?': 1 }] : [], rowCount: yes ? 1 : 0 });

test('lists the large pictures largest first, with their pixels, whose they are, and where to upload them again', async () => {
  mockDb.queueResponse(has(true), has(true), { rows: [
    { company_id: 4, company_name: 'Ponni Engineering', purpose: 'machine-images', filename: MACHINE_FILE,
      storage_key: `company-4/images/machines/${MACHINE_FILE}`, size_bytes: '4823000', created_at: '2026-10-12T05:00:00Z',
      machines: 'VMC - 9 - M', operators: null, company_picture: false },
    { company_id: 4, company_name: 'Ponni Engineering', purpose: 'operator-photos', filename: OPERATOR_FILE,
      storage_key: `company-4/images/operators/${OPERATOR_FILE}`, size_bytes: '912000', created_at: '2026-12-03T05:00:00Z',
      machines: null, operators: 'Saran', company_picture: false }
  ] }, { rows: [{ n: 41 }] });
  const lines = [];
  const { rows } = await report({ db: mockDb, store, overKb: 500, log: line => lines.push(line) });

  expect(rows.map(r => [r.kind, r.pixels, r.whose])).toEqual([
    ['machines', '4032 × 3024', 'VMC - 9 - M'],
    ['operators', 'file missing', 'Saran']
  ]);
  const text = lines.join('\n');
  expect(text).toContain('Pictures over 500 KB, largest first (2 of 41):');
  expect(text).toMatch(/4\.6 MB +4032 × 3024 +machine photo +Ponni Engineering +VMC - 9 - M +2026-10-12/);
  expect(text).toContain('Master → Machines → edit the machine → its photo');
  expect(text).toContain('Master → Operators → edit the operator → Replace photo');
  expect(text).toContain('Read only: nothing was changed.');

  // read only, and over 500 KB
  for (const call of mockDb.calls()) expect(call.text).not.toMatch(/\b(UPDATE|DELETE|INSERT|ALTER|DROP)\b/i);
  expect(mockDb.calls()[2].params).toEqual([512000, 500]);
});

test('before migration 074 (no operator photos yet) it still runs', async () => {
  mockDb.queueResponse(has(false), has(true), { rows: [] }, { rows: [{ n: 3 }] });
  const lines = [];
  await report({ db: mockDb, store, overKb: 200, log: line => lines.push(line) });
  expect(mockDb.calls()[2].text).not.toContain('o.photo_url');
  expect(lines).toEqual(['No kept picture is over 200 KB (3 pictures in all). Nothing to upload again.']);
});

test('--over sets the size, in KB', () => {
  expect(optionsOf(['--over', '200'])).toEqual({ overKb: 200 });
  expect(optionsOf([])).toEqual({ overKb: 500 });
  expect(optionsOf(['--over', 'lots'])).toEqual({ overKb: 500 });
});
