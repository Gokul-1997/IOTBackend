/** Shared image contract. Importing this module never opens a database. */
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
const URL_PATTERN = /^\/api\/files\/companies\/([1-9]\d*)\/images\/machines\/([0-9a-f-]+\.(?:jpg|png|webp))$/;
/* The pictures a company keeps, each in its own folder: machine photos, operator
   photos (3 Dec 2026) and the company's own picture (3 Dec 2026). The folder
   name is in the URL; the purpose is what media_assets records. */
const KINDS = { machines: 'machine-images', operators: 'operator-photos', company: 'company-logos' };
const KIND_URL_PATTERN = /^\/api\/files\/companies\/([1-9]\d*)\/images\/(machines|operators|company)\/([0-9a-f-]+\.(?:jpg|png|webp))$/;

function directory(company, kind = 'machines') { return `company-${company}/images/${kind}`; }
function fileUrl(company, filename, kind = 'machines') { return `/api/files/companies/${company}/images/${kind}/${filename}`; }
function typeOf(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length >= 45 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      && buffer.readUInt32BE(8) === 13 && buffer.toString('ascii', 12, 16) === 'IHDR'
      && buffer.readUInt32BE(16) > 0 && buffer.readUInt32BE(20) > 0
      && buffer.toString('ascii', buffer.length - 8, buffer.length - 4) === 'IEND') {
    return { mime: 'image/png', extension: 'png' };
  }
  if (buffer.length >= 12 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
      && buffer[buffer.length - 2] === 255 && buffer[buffer.length - 1] === 217) return { mime: 'image/jpeg', extension: 'jpg' };
  if (buffer.length >= 20 && buffer.toString('ascii', 0, 4) === 'RIFF'
      && buffer.readUInt32LE(4) === buffer.length - 8 && buffer.toString('ascii', 8, 12) === 'WEBP'
      && ['VP8 ', 'VP8L', 'VP8X'].includes(buffer.toString('ascii', 12, 16))) return { mime: 'image/webp', extension: 'webp' };
  return null;
}

/* No side longer than this is kept (3 Dec 2026, the user: "a high-resolution
   image makes pages load slowly"). The app frames a photo and makes it small
   before it is uploaded — 1600 × 1200 at most — so only a picture sent some
   other way (an old page left open, a script) comes near it; a huge one would
   make every screen that shows it slow, and a phone's browser give up. */
const MAX_SIDE = 2560;

/** Width and height from the picture's own header, without decoding it; null when the header is not whole. */
function imageSize(buffer) {
  const type = typeOf(buffer);
  if (!type) return null;
  if (type.mime === 'image/png') return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  return type.mime === 'image/webp' ? webpSize(buffer) : jpegSize(buffer);
}

function jpegSize(buffer) {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }                                        // fill byte
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }  // markers with no length
    if (marker === 0xd9 || marker === 0xda) return null;                                   // image data before any frame header
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    // SOF0–SOF15 carry the size; C4 (tables), C8 (reserved) and CC (arithmetic) do not
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > buffer.length) return null;
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
    }
    offset += 2 + length;
  }
  return null;
}

function webpSize(buffer) {
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buffer.length >= 30) return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  if (chunk === 'VP8 ' && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

module.exports = { MAX_BYTES, MAX_SIDE, ALLOWED_MIME, FILE_PATTERN, URL_PATTERN, KINDS, KIND_URL_PATTERN, directory, fileUrl, typeOf, imageSize };
