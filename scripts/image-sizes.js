#!/usr/bin/env node
/*
 * Which kept pictures are large? (3 Dec 2026, the user: "a high-resolution
 * image makes pages load slowly".)
 *
 *   cd <the API folder> && node scripts/image-sizes.js              (pictures over 500 KB)
 *   cd <the API folder> && node scripts/image-sizes.js --over 200   (over 200 KB)
 *
 * Since 3 Dec 2026 every picture is framed and made small in the browser
 * before it is uploaded — machine photos 1600 × 1200 at most, operator photos
 * 800 × 800, the company picture 512 × 512, typically 50–300 KB. Pictures
 * uploaded before that keep their original size: a phone photo of 3–5 MB,
 * downloaded whole wherever it shows, even as a 30-pixel thumbnail. This lists
 * them, largest first, with whose they are, so they can be uploaded again on
 * their page (where they are framed and made small).
 *
 * Read only: it reads the media catalogue and the files' headers, and changes
 * nothing. It uses the API's .env, so run it on the API server.
 */
const { imageSize } = require('../src/files/image-types');

const KIND_OF = { 'machine-images': 'machines', 'operator-photos': 'operators', 'company-logos': 'company' };
const LABEL = { machines: 'machine photo', operators: 'operator photo', company: 'company picture' };
const WHERE = {
  machines: 'Master → Machines → edit the machine → its photo',
  operators: 'Master → Operators → edit the operator → Replace photo',
  company: 'My Profile → Company picture → Replace picture (the company admin)'
};

function optionsOf(args) {
  const i = args.indexOf('--over');
  const over = i >= 0 ? Number(args[i + 1]) : 500;
  return { overKb: Number.isFinite(over) && over >= 0 ? over : 500 };
}

function size(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Whether a column exists: operators.photo_url arrives with migration 074. */
async function hasColumn(db, table, column) {
  const { rows } = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`, [table, column]);
  return rows.length > 0;
}

async function report({ db, store, overKb = 500, limit = 500, log = console.log }) {
  const [operatorPhotos, companyPictures] = await Promise.all([hasColumn(db, 'operators', 'photo_url'), hasColumn(db, 'companies', 'logo_url')]);
  const url = kind => `'/api/files/companies/' || a.company_id || '/images/${kind}/' || a.filename`;
  const { rows } = await db.query(`
    SELECT a.company_id, c.company_name, a.purpose, a.filename, a.storage_key, a.size_bytes::bigint AS size_bytes, a.created_at,
      (SELECT string_agg(m.machine_serial_no, ', ' ORDER BY m.machine_serial_no) FROM machines m
        WHERE m.company_id = a.company_id AND m.image_url = ${url('machines')}) AS machines,
      ${operatorPhotos ? `(SELECT string_agg(o.operator_name, ', ' ORDER BY o.operator_name) FROM operators o
        WHERE o.company_id = a.company_id AND o.photo_url = ${url('operators')})` : 'NULL'} AS operators,
      ${companyPictures ? `(c.logo_url = ${url('company')})` : 'false'} AS company_picture
    FROM media_assets a LEFT JOIN companies c ON c.id = a.company_id
    WHERE a.size_bytes > $1
    ORDER BY a.size_bytes DESC
    LIMIT $2`, [Math.round(overKb * 1024), limit]);
  const { rows: [count] } = await db.query('SELECT count(*)::int AS n FROM media_assets');

  if (!rows.length) {
    log(`No kept picture is over ${size(overKb * 1024)} (${count?.n ?? 0} pictures in all). Nothing to upload again.`);
    return { rows: [] };
  }
  log(`Pictures over ${size(overKb * 1024)}, largest first (${rows.length} of ${count?.n ?? rows.length}):`);
  log('');
  const found = [];
  for (const row of rows) {
    const kind = KIND_OF[row.purpose] || 'machines';
    let pixels = 'file missing';
    try {
      const folder = row.storage_key.slice(0, row.storage_key.lastIndexOf('/'));
      const dimensions = imageSize(await store.read(folder, row.filename));
      pixels = dimensions ? `${dimensions.width} × ${dimensions.height}` : 'unreadable';
    } catch { /* said as "file missing" */ }
    const whose = row.machines || row.operators || (row.company_picture ? 'the company’s picture' : 'not in use');
    const when = row.created_at ? new Date(row.created_at).toISOString().slice(0, 10) : '';
    found.push({ ...row, kind, pixels, whose });
    log(`  ${size(Number(row.size_bytes)).padStart(7)}  ${pixels.padEnd(13)}  ${LABEL[kind].padEnd(15)}  ${String(row.company_name || `company ${row.company_id}`).padEnd(24)}  ${whose}  ${when}`);
  }
  log('');
  log('Upload each again on its page; it is framed there and saved small (about 50–300 KB):');
  for (const kind of [...new Set(found.map(row => row.kind))]) log(`  ${LABEL[kind].padEnd(15)}  ${WHERE[kind]}`);
  log('Pictures marked "not in use" are no longer shown anywhere. Read only: nothing was changed.');
  return { rows: found };
}

if (require.main === module) {
  const db = require('../src/db');                // reads the API's .env
  const store = require('../src/files/local-storage');
  report({ db, store, ...optionsOf(process.argv.slice(2)) })
    .then(() => db.end?.())
    .then(() => process.exit(0), err => { console.log(`FAILED: ${err.message}`); process.exit(1); });
}

module.exports = { report, optionsOf };
