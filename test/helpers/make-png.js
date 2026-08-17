/** Minimal dependency-free PNG encoder, used to build a real vision test image. */

import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * Build a PNG of `size`x`size` split into four solid quadrants.
 * @returns {Buffer}
 */
export function makeQuadrantPng(size = 96) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const colors = [
    [220, 30, 30], // top-left    red
    [30, 90, 220], // top-right   blue
    [30, 170, 60], // bottom-left green
    [240, 220, 40], // bottom-right yellow
  ];
  let p = 0;
  for (let y = 0; y < size; y += 1) {
    raw[p] = 0; // filter: none
    p += 1;
    for (let x = 0; x < size; x += 1) {
      const q = (y < size / 2 ? 0 : 2) + (x < size / 2 ? 0 : 1);
      raw[p] = colors[q][0];
      raw[p + 1] = colors[q][1];
      raw[p + 2] = colors[q][2];
      p += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function makeQuadrantDataUrl(size = 96) {
  return `data:image/png;base64,${makeQuadrantPng(size).toString('base64')}`;
}
