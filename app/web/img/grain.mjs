// Writes grain.png beside it: our own generated static grain for the slate frame (app.css --grain, prototype/app.html).
// A 256 px tile shown at 128 CSS px (one tile pixel per device pixel on a 2x display), per-pixel noise with no
// correlation between neighbours, triangular around zero: below zero a dark speck, above it a light one, as alpha.
// It sits under the frame's colour layer only, never under text panels, so contrast does not depend on it.
// Deterministic: the same seed gives the same bytes.  usage: node app/web/img/grain.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { resolve } from 'node:path';

const SIZE = 256, STEPS = 8;
const DARK_RGB = [0x0E, 0x14, 0x1C], LIGHT_RGB = [0xFF, 0xFF, 0xFF];
const DARK = 0.16, LIGHT = 0.05; // the strongest speck's alpha on each side

let seed = 0x9E3779B9;
const uniform = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 2 ** 32; };

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0; // filter: none
  for (let x = 0; x < SIZE; x++) {
    const s = uniform() + uniform() - 1;
    const step = Math.min(STEPS, Math.round(Math.abs(s) * STEPS)) / STEPS;
    const [r, g, b] = s < 0 ? DARK_RGB : LIGHT_RGB;
    const o = y * (SIZE * 4 + 1) + 1 + x * 4;
    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = Math.round(step * (s < 0 ? DARK : LIGHT) * 255);
  }
}
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xFFFFFFFF; for (const b of buf) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]), c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
const out = resolve(import.meta.dirname, 'grain.png');
writeFileSync(out, png);
console.log(`grain: ${out} (${png.length} bytes)`);
