// Writes the app icon PNGs from one SVG (docs/requirements.md section 13): icon-<size>.png at each size the .icns
// needs, which app/build.sh reads, and favicon-16.png and favicon-32.png, which the page and the prototype link.
// Each size is drawn from the SVG at that size by chrome-headless-shell, not scaled from a larger PNG.
// Below 128 px the element with id="grain" is left out: there the grain only muddies the slate.
// The favicons crop to the tile (the 824 px body, no shadow), so a browser tab gets the whole 16 px.
// Rerun this after an edit to icon.svg and commit the PNGs with it.
// usage: node app/web/dev/icon.mjs [--svg <file>] [--out <dir>]   (default: app/web/icon/icon.svg into app/web/icon;
//        prints one line per PNG: its name, size and bytes)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';

const SIZES = [16, 32, 64, 128, 256, 512, 1024];
const FAVICONS = [16, 32];
const GRAIN_FROM = 128;
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const iconDir = resolve(import.meta.dirname, '../icon');
const src = resolve(arg('--svg') ?? join(iconDir, 'icon.svg'));
const out = resolve(arg('--out') ?? iconDir);
const svg = readFileSync(src, 'utf8');
if (!svg.includes('width="1024" height="1024" viewBox="0 0 1024 1024"')) throw new Error(`${src} is not a 1024 px canvas`);
if (!/<rect id="grain"[^>]*\/>/.test(svg)) throw new Error(`${src} has no <rect id="grain" .../> to leave out`);

// the same binary the page checks use (cdp/run.sh): chrome-headless-shell only, never a browser app
function chrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const found = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((d) => d.startsWith('chromium_headless_shell-'))
    .sort((a, b) => +a.split('-')[1] - +b.split('-')[1])
    .map((d) => join(cache, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'))
    .filter(existsSync);
  if (!found.length) throw new Error('no chrome-headless-shell in ' + cache + ' (npx playwright install --only-shell)');
  return found.at(-1);
}

// width and height from the PNG's IHDR chunk
const pngSize = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];

// the SVG at s px; a favicon shows only the tile, without its drop shadow
function at(s, favicon) {
  let doc = svg.replace('width="1024" height="1024"', `width="${s}" height="${s}"`);
  if (s < GRAIN_FROM) doc = doc.replace(/\s*<rect id="grain"[^>]*\/>/, '');
  if (favicon) doc = doc.replace('viewBox="0 0 1024 1024"', 'viewBox="100 100 824 824"').replace(' filter="url(#shadow)"', '');
  return doc;
}

const bin = chrome();
const tmp = mkdtempSync(join(tmpdir(), 'synopia-icon-'));
mkdirSync(out, { recursive: true });
try {
  const jobs = [...SIZES.map((s) => [s, `icon-${s}.png`, false]), ...FAVICONS.map((s) => [s, `favicon-${s}.png`, true])];
  for (const [s, name, favicon] of jobs) {
    const page = join(tmp, name + '.html');
    writeFileSync(page, `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${at(s, favicon)}`);
    const file = join(out, name);
    execFileSync(bin, [
      `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=1',
      '--default-background-color=00000000', `--window-size=${s},${s}`, `--screenshot=${file}`, 'file://' + page,
    ], { stdio: 'ignore' });
    const png = readFileSync(file);
    const [w, h] = pngSize(png);
    if (w !== s || h !== s) throw new Error(`${name} is ${w}x${h}`);
    console.log(`icon: ${name} (${s}x${s}, ${png.length} bytes)`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
