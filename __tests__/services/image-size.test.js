/*
 * A picture's width and height, read from its header (3 Dec 2026, the user:
 * "a high-resolution image makes pages load slowly"). The app makes photos
 * small before uploading them; the server refuses one over MAX_SIDE pixels on
 * its longest side, so nothing huge is ever kept, whatever sent it.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { imageSize, typeOf, MAX_SIDE } = require('../../src/files/image-types');
const { checkImage } = require('../../src/files/media.service');

/** A PNG with this header: signature, IHDR, IEND — what typeOf accepts. */
function png(width, height) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8); ihdr.writeUInt32BE(height, 12); ihdr[16] = 8; ihdr[17] = 2;
  const iend = Buffer.alloc(12); iend.write('IEND', 4, 'ascii');
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ihdr, iend]);
}

/** A JPEG: SOI, the segments given, a frame header (SOF), then EOI. */
function jpeg(width, height, { sof = 0xc0, before = [], fill = 0 } = {}) {
  const sofSegment = Buffer.from([0xff, sof, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03,
    1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...before, Buffer.alloc(fill, 0xff), sofSegment, Buffer.from([0xff, 0xd9])]);
}
const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.alloc(9)]);
const dht = Buffer.concat([Buffer.from([0xff, 0xc4, 0x00, 0x05]), Buffer.from([0x00, 0x01, 0x02])]);

/** A WebP of the given chunk, padded so its RIFF size is right. */
function webp(chunk, body) {
  const data = Buffer.concat([Buffer.from(chunk, 'ascii'), Buffer.alloc(4), body]);
  data.writeUInt32LE(body.length, 4);
  const file = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii'), data]);
  file.writeUInt32LE(file.length - 8, 4);
  return file;
}
function vp8(width, height) {
  const body = Buffer.alloc(14);
  body[3] = 0x9d; body[4] = 0x01; body[5] = 0x2a;
  body.writeUInt16LE(width, 6); body.writeUInt16LE(height, 8);
  return webp('VP8 ', body);
}
function vp8l(width, height) {
  const body = Buffer.alloc(10);
  body[0] = 0x2f;
  body.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 1);
  return webp('VP8L', body);
}
function vp8x(width, height) {
  const body = Buffer.alloc(10);
  body.writeUIntLE(width - 1, 4, 3); body.writeUIntLE(height - 1, 7, 3);
  return webp('VP8X', body);
}

test('reads a PNG’s size from its header', () => {
  expect(imageSize(png(1600, 1200))).toEqual({ width: 1600, height: 1200 });
  const fixture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9kAAAAASUVORK5CYII=', 'base64');
  expect(imageSize(fixture)).toEqual({ width: 1, height: 1 });
});

test('reads a JPEG’s size from its frame header, past other segments and fill bytes', () => {
  expect(imageSize(jpeg(800, 600, { before: [app0] }))).toEqual({ width: 800, height: 600 });
  expect(imageSize(jpeg(4032, 3024, { before: [app0, dht], fill: 3 }))).toEqual({ width: 4032, height: 3024 });
  expect(imageSize(jpeg(640, 480, { sof: 0xc2 }))).toEqual({ width: 640, height: 480 });     // progressive
});

test('a JPEG whose image data starts before any frame header has no size', () => {
  const noFrame = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff, 0xda, 0x00, 0x02, 0x00, 0x00, 0xff, 0xd9])]);
  expect(typeOf(noFrame)).not.toBeNull();
  expect(imageSize(noFrame)).toBeNull();
});

test('reads a WebP’s size: lossy, lossless and extended', () => {
  expect(imageSize(vp8(1600, 1200))).toEqual({ width: 1600, height: 1200 });
  expect(imageSize(vp8l(800, 800))).toEqual({ width: 800, height: 800 });
  expect(imageSize(vp8x(512, 512))).toEqual({ width: 512, height: 512 });
});

test('anything that is not a picture has no size', () => {
  expect(imageSize(Buffer.from('<svg/>'))).toBeNull();
  expect(imageSize(null)).toBeNull();
});

describe('the upload check', () => {
  const file = (buffer, mimetype) => ({ buffer, mimetype, size: buffer.length });

  test('a picture longer than MAX_SIDE on any side is refused, saying its size and what to do', () => {
    expect(MAX_SIDE).toBe(2560);
    for (const [buffer, mime] of [[png(4032, 3024), 'image/png'], [jpeg(1000, 4000), 'image/jpeg'], [vp8x(2561, 10), 'image/webp']]) {
      let thrown;
      try { checkImage(file(buffer, mime)); } catch (error) { thrown = error; }
      expect(thrown).toMatchObject({ status: 400, code: 'IMAGE_TOO_MANY_PIXELS' });
      expect(thrown.message).toMatch(/^Image is \d+ × \d+ pixels; at most 2560 on its longest side is kept\. Reload the page/);
    }
  });

  test('pictures the app makes pass, and say their size', () => {
    expect(checkImage(file(vp8(1600, 1200), 'image/webp'))).toEqual({ width: 1600, height: 1200 });
    expect(checkImage(file(vp8l(800, 800), 'image/webp'))).toEqual({ width: 800, height: 800 });
    expect(checkImage(file(jpeg(1600, 1200), 'image/jpeg'))).toEqual({ width: 1600, height: 1200 });
    expect(checkImage(file(png(2560, 1920), 'image/png'))).toEqual({ width: 2560, height: 1920 });
  });

  test('a JPEG with no frame header is refused as not a whole picture', () => {
    const noFrame = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, Buffer.from([0xff, 0xda, 0x00, 0x02, 0x00, 0x00, 0xff, 0xd9])]);
    expect(() => checkImage(file(noFrame, 'image/jpeg'))).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_IMAGE_CONTENT' }));
  });
});
