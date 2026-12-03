const crypto = require('crypto');
const db = require('../db');
const local = require('./local-storage');
const access = require('../middleware/access.middleware');
const { effectivePlantId, idOrNull, resolvePlantId } = require('../lib/plant-scope');
const { MAX_BYTES, MAX_SIDE, ALLOWED_MIME, FILE_PATTERN, URL_PATTERN, KINDS, KIND_URL_PATTERN, directory, fileUrl, typeOf, imageSize } = require('./image-types');
const READ_PERMISSIONS = ['page:machines:view', 'page:machines:create', 'page:machines:edit',
  'page:dashboard:view', 'page:dashboard:live:view', 'page:quality:view', 'page:analytics-maintenance:view'];

function requireCompany(user) {
  const company = idOrNull(user?.company_id, 'Company');
  if (!company) throw { status: 403, message: 'Select a company account before uploading or reading files', code: 'COMPANY_REQUIRED' };
  return company;
}

async function uploadMachineImage(user, file, selectedPlant) {
  const company = requireCompany(user);
  checkImage(file);
  // A new machine's image can be previewed before its machine record exists.
  // Its temporary access is tied to the uploader and an actual owned plant.
  const plant = await resolvePlantId(db, { ...user, plant_id: effectivePlantId(user) }, selectedPlant);
  return storeImage(user, company, file, 'machines', plant);
}

/* An operator's photo or the company's own picture (3 Dec 2026): kept as a
   machine photo is — its own UUID file in the company's folder for its kind,
   catalogued with owner, type, size and checksum — but with no plant: the
   operators and the company are company-wide. */
async function uploadPicture(user, file, kind) {
  if (kind !== 'operators' && kind !== 'company') throw { status: 400, message: 'Unknown kind of picture' };
  const company = requireCompany(user);
  checkImage(file);
  return storeImage(user, company, file, kind, null);
}

function checkImage(file) {
  if (!file) throw { status: 400, message: 'Choose an image to upload', code: 'NO_FILE' };
  if (!Buffer.isBuffer(file.buffer) || !file.buffer.length || file.buffer.length > MAX_BYTES) {
    throw { status: 400, message: 'Image must be nonempty and 5 MB or smaller', code: 'IMAGE_TOO_LARGE' };
  }
  const type = typeOf(file.buffer);
  if (!type || type.mime !== file.mimetype) throw { status: 400, message: 'File content must match its JPEG, PNG or WebP image type', code: 'INVALID_IMAGE_CONTENT' };
  const size = imageSize(file.buffer);
  if (!size || !size.width || !size.height) throw { status: 400, message: 'File content must be a whole JPEG, PNG or WebP image', code: 'INVALID_IMAGE_CONTENT' };
  if (Math.max(size.width, size.height) > MAX_SIDE) {
    throw { status: 400, code: 'IMAGE_TOO_MANY_PIXELS',
      message: `Image is ${size.width} × ${size.height} pixels; at most ${MAX_SIDE} on its longest side is kept. Reload the page and choose it again: it is framed and made smaller before it is uploaded.` };
  }
  return size;
}

async function storeImage(user, company, file, kind, plant) {
  const type = typeOf(file.buffer);
  const size = imageSize(file.buffer);
  const id = crypto.randomUUID();
  const filename = `${id}.${type.extension}`;
  const relative = directory(company, kind);
  const storageKey = `${relative}/${filename}`;
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  await local.ensureDirectory(relative);
  await local.write(relative, filename, file.buffer);
  try {
    await db.query(`INSERT INTO media_assets
      (id,company_id,plant_id,purpose,storage_key,filename,mime_type,size_bytes,sha256,uploaded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, company, plant, KINDS[kind], storageKey, filename, type.mime, file.buffer.length, sha, user.id]);
  } catch (error) {
    // Compensate only the newly allocated UUID. Never delete a previous image.
    await local.remove(relative, filename).catch(() => {});
    throw error;
  }
  return { id, filename, mime_type: type.mime, size_bytes: file.buffer.length, width: size?.width ?? null, height: size?.height ?? null,
    fileUrl: fileUrl(company, filename, kind) };
}

function parseReference(value) {
  const match = typeof value === 'string' && URL_PATTERN.exec(value);
  if (!match || !FILE_PATTERN.test(match[2])) return null;
  const company = Number(match[1]);
  return Number.isSafeInteger(company) ? { company, filename: match[2] } : null;
}
async function getAsset(company, filename, client = db, kind = 'machines') {
  const { rows } = await client.query(`SELECT id,company_id,plant_id,purpose,storage_key,filename,mime_type,size_bytes,sha256,uploaded_by
    FROM media_assets WHERE company_id=$1 AND filename=$2 AND purpose=$3`, [company, filename, KINDS[kind]]);
  const asset = rows[0];
  // Stored paths are checked too: an old/manual database edit cannot turn the
  // private-file route into an arbitrary local-file reader.
  if (!asset || asset.storage_key !== `${directory(company, kind)}/${filename}` || !ALLOWED_MIME.has(asset.mime_type)) {
    throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  }
  return asset;
}

/* Who sees which picture: an operator's photo, the people who work with the
   operators (their pages, the Operator Panel, Operator Performance); the
   company's picture, everyone of the company — it is in every page's header. */
const PICTURE_READERS = {
  operators: ['page:operators:view', 'page:operators:create', 'page:operators:edit', 'page:assignments:view',
    'page:dashboard:operator', 'page:dashboard:live:view', 'page:analytics-operators:view'],
  company: null
};
async function authorizeRead(user, company, filename, kind = 'machines') {
  if (kind !== 'machines') {
    if (!KINDS[kind] || requireCompany(user) !== company || !FILE_PATTERN.test(filename)) throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
    if (PICTURE_READERS[kind] && await access.denialForAny(user, PICTURE_READERS[kind])) throw { status: 403, message: 'Permission denied', code: 'PERMISSION_DENIED' };
    return getAsset(company, filename, db, kind);
  }
  if (requireCompany(user) !== company || !FILE_PATTERN.test(filename)) throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  if (await access.denialForAny(user, READ_PERMISSIONS)) throw { status: 403, message: 'Permission denied', code: 'PERMISSION_DENIED' };
  const asset = await getAsset(company, filename);
  const plant = effectivePlantId(user);
  const companyAdmin = (user.roles || []).some(role => ['COMPANY_ADMIN', 'ADMIN'].includes(role));
  if (companyAdmin) return asset;
  const { rows } = await db.query(`SELECT
      EXISTS(SELECT 1 FROM machines WHERE company_id=$1 AND image_url=$2) AS assigned,
      EXISTS(SELECT 1 FROM machines WHERE company_id=$1 AND image_url=$2
        AND ($3::int IS NULL OR plant_id=$3)) AS allowed`, [company, fileUrl(company, filename), plant]);
  if (rows[0]?.allowed === true) return asset;
  // Assignment always wins over uploader access: a machine moved out of the
  // uploader's plant must no longer be visible through the old preview URL.
  if (rows[0]?.assigned === true || Number(asset.uploaded_by) !== Number(user.id)
      || (plant != null && Number(asset.plant_id) !== plant)) throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  if (await access.denialForAny(user, ['page:machines:create', 'page:machines:edit'])) {
    throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  }
  return asset;
}

/** Machine create/edit must use a local asset owned by the actual tenant.
 * Legacy remote URLs may only be kept unchanged during an ordinary edit;
 * they are migrated separately and are never fetched by this service. */
async function validateImageReference({ user, imageUrl, plantId, existingImageUrl, client = db }) {
  if (imageUrl == null || imageUrl === '') return null;
  if (typeof imageUrl !== 'string') throw { status: 400, message: 'Image reference is not valid' };
  const parsed = parseReference(imageUrl);
  if (!parsed) {
    if (/^https?:\/\//i.test(imageUrl) && imageUrl === existingImageUrl) return imageUrl;
    throw { status: 400, message: 'Upload an image using this company account first', code: 'INVALID_IMAGE_REFERENCE' };
  }
  const company = requireCompany(user);
  if (parsed.company !== company) throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  const asset = await getAsset(company, parsed.filename, client);
  const ownPlant = effectivePlantId(user);
  if (ownPlant != null && Number(plantId) !== ownPlant) throw { status: 403, message: 'You can only manage machines in your own plant' };
  // Existing images follow their machine when an authorized administrator
  // moves it. A fresh image cannot be borrowed from a different plant.
  if (imageUrl !== existingImageUrl && (asset.plant_id == null || Number(asset.plant_id) !== Number(plantId))) {
    throw { status: 400, message: 'Upload this image for the selected machine plant', code: 'IMAGE_PLANT_MISMATCH' };
  }
  return imageUrl;
}

/** A picture's reference as stored on its record: this company's uploaded
 * operator photo or company picture, or null to remove it. A value that was
 * already on the record is kept unchanged (a picture set before, such as a
 * company logo address entered by S&T). */
async function validatePictureReference({ user, imageUrl, kind, existingUrl, client = db }) {
  if (imageUrl == null || imageUrl === '') return null;
  if (typeof imageUrl !== 'string') throw { status: 400, message: 'Picture reference is not valid' };
  if (imageUrl === existingUrl) return imageUrl;
  const match = KIND_URL_PATTERN.exec(imageUrl);
  if (!match || match[2] !== kind || !FILE_PATTERN.test(match[3])) {
    throw { status: 400, message: 'Upload the picture using this company account first', code: 'INVALID_IMAGE_REFERENCE' };
  }
  if (Number(match[1]) !== requireCompany(user)) throw { status: 404, message: 'Image not found', code: 'IMAGE_NOT_FOUND' };
  await getAsset(Number(match[1]), match[3], client, kind);
  return imageUrl;
}

module.exports = { MAX_BYTES, MAX_SIDE, ALLOWED_MIME, READ_PERMISSIONS, FILE_PATTERN, KINDS, requireCompany, directory, fileUrl, typeOf, checkImage,
  uploadMachineImage, uploadPicture, parseReference, authorizeRead, validateImageReference, validatePictureReference };
