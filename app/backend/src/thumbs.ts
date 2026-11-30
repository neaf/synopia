// Thumbnails of the images the page shows in the log (R5.12b, 2026-11-30): `GET /api/image?…&thumb=1`. A
// thumbnail is at most 3 transcript lines high (about 58 px), but a web view decodes an image at its own size
// whatever box it is drawn in: a Retina page shot of 2560 x 1640 is 16 MB of pixels, and a day's sessions read
// dozens (the web view held 1.1 GB after 2 hours). So an image taller than THUMB_H is served scaled to that
// height, its shape kept (the box the page sizes from the item's `w`/`h` doesn't change), which covers a 2x and a
// 3x screen. The viewer still loads the image itself. Scaled with macOS `sips` (its man page: `--resampleHeight`,
// `-s format`), one run at a time; the result is kept by the image's hash, 16 MB at most. A GIF is never scaled
// (it may move), nor anything sips can't read: then the image goes as it is.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { imageSize } from './transcript.ts';

export const THUMB_H = 240;
const KEEP_BYTES = 16 * 1024 * 1024;
const SIPS_MS = 10_000;
export type Img = { type: string; body: Buffer };
// scales an image to `h` pixels high, its width in proportion; null when it can't
export type Shrink = (img: Img, h: number) => Promise<Img | null>;

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
// `sips -s format <png|jpeg> --resampleHeight <h> <in> --out <out>`, in a temp folder of its own; a WebP comes out a PNG
export function sipsShrink(bin = '/usr/bin/sips'): Shrink {
  return async (img, h) => {
    const ext = EXT[img.type]; if (!ext) return null;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'synopia-thumb-'));
    const jpeg = img.type === 'image/jpeg', src = path.join(dir, `in.${ext}`), out = path.join(dir, jpeg ? 'out.jpg' : 'out.png');
    try {
      await writeFile(src, img.body);
      const ok = await new Promise<boolean>((r) => execFile(bin, ['-s', 'format', jpeg ? 'jpeg' : 'png', '--resampleHeight', String(h), src, '--out', out], { timeout: SIPS_MS }, (e) => r(!e)));
      return ok ? { type: jpeg ? 'image/jpeg' : 'image/png', body: await readFile(out) } : null;
    } catch {
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export class Thumbs {
  private kept = new Map<string, Img>(); // hash -> thumbnail, oldest first
  private bytes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private shrink: Shrink;
  private keepBytes: number;
  constructor(shrink: Shrink = sipsShrink(), keepBytes = KEEP_BYTES) { this.shrink = shrink; this.keepBytes = keepBytes; }

  // the thumbnail of an image: itself when it is THUMB_H high or less, a GIF, or not scaled
  async of(img: Img): Promise<Img> {
    if (img.type === 'image/gif') return img;
    const size = imageSize(img.type, img.body.subarray(0, 64 * 1024).toString('base64'));
    if (!size || size.h <= THUMB_H) return img;
    const key = createHash('sha1').update(img.body).digest('hex');
    const have = this.kept.get(key);
    if (have) { this.kept.delete(key); this.kept.set(key, have); return have; }
    const run = this.queue.then(() => this.kept.get(key) ?? this.shrink(img, THUMB_H));
    this.queue = run.catch(() => null);
    const small = await run.catch(() => null);
    if (!small) return img;
    if (!this.kept.has(key)) {
      this.kept.set(key, small); this.bytes += small.body.length;
      for (const [k, v] of this.kept) { if (this.bytes <= this.keepBytes) break; this.kept.delete(k); this.bytes -= v.body.length; }
    }
    return small;
  }
}
