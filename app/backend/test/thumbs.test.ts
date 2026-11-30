// Thumbnails of the log's images (thumbs.ts, 2026-11-30): an image taller than THUMB_H scaled to that height, kept by
// its hash within a budget; a small one, a GIF or one that can't be scaled goes as it is. And sips itself, once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Thumbs, THUMB_H, sipsShrink } from '../src/thumbs.ts';
import type { Img } from '../src/thumbs.ts';
import { deflateSync, crc32 } from 'node:zlib';
import { imageSize } from '../src/transcript.ts';

// a made-up w x h PNG, one grey (images.test.ts has the same)
function png(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type, 'latin1'), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(t));
    return Buffer.concat([len, t, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const rows = Buffer.alloc((w + 1) * h, 0x99);
  for (let y = 0; y < h; y++) rows[y * (w + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const pngImg = (w: number, h: number): Img => ({ type: 'image/png', body: png(w, h) });
// a shrink that records its calls and returns a made-up image of the asked height
function fake() {
  const calls: number[] = [];
  const shrink = async (img: Img, h: number) => { calls.push(h); return { type: img.type, body: png(10, h) }; };
  return { calls, shrink };
}

test('Thumbs: a tall image is scaled to THUMB_H once, then served from what is kept', async () => {
  const f = fake(), t = new Thumbs(f.shrink), shot = pngImg(2560, 1640);
  const a = await t.of(shot), b = await t.of({ type: 'image/png', body: Buffer.from(shot.body) });
  assert.deepEqual(f.calls, [THUMB_H]);
  assert.equal(imageSize('image/png', a.body.toString('base64'))?.h, THUMB_H);
  assert.equal(a, b);
});

test('Thumbs: an image THUMB_H high or less, a GIF and one sips fails on go as they are', async () => {
  const f = fake(), t = new Thumbs(f.shrink);
  const small = pngImg(800, THUMB_H), gif: Img = { type: 'image/gif', body: Buffer.from('GIF89a\x00\x04\x00\x04\x00\x00\x00\x00', 'latin1') };
  assert.equal(await t.of(small), small);
  assert.equal(await t.of(gif), gif);
  assert.deepEqual(f.calls, []);
  const failing = new Thumbs(async () => null), tall = pngImg(100, 900);
  assert.equal(await failing.of(tall), tall);
});

test('Thumbs: what is kept stays within its budget, the least recently served going first', async () => {
  const f = fake(), one = png(10, THUMB_H).length, t = new Thumbs(f.shrink, one * 2);
  const a = pngImg(300, 1000), b = pngImg(301, 1000), c = pngImg(302, 1000);
  await t.of(a); await t.of(b); await t.of(a); await t.of(c); // b is the least recent when c comes
  assert.equal(f.calls.length, 3);
  await t.of(a); assert.equal(f.calls.length, 3);
  await t.of(b); assert.equal(f.calls.length, 4);
});

test('sipsShrink: macOS sips scales a PNG and a JPEG to the height asked, the shape kept', { skip: !fs.existsSync('/usr/bin/sips') && 'no /usr/bin/sips' }, async () => {
  const shrink = sipsShrink();
  const p = await shrink(pngImg(400, 600), THUMB_H);
  assert.equal(p?.type, 'image/png');
  assert.deepEqual(imageSize('image/png', p!.body.toString('base64')), { w: 160, h: THUMB_H });
  const j = await shrink(p!, 120).then((x) => x && shrink({ type: 'image/jpeg', body: x.body }, 60)); // a PNG labelled a JPEG: sips goes by the bytes
  assert.equal(j?.type, 'image/jpeg');
  assert.deepEqual(imageSize('image/jpeg', j!.body.toString('base64')), { w: 40, h: 60 });
  assert.equal(await shrink({ type: 'image/png', body: Buffer.from('not an image') }, THUMB_H), null);
});
