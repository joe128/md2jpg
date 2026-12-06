// End-to-end tests: run md2jpg as a program and check the files it writes.
// Needs a browser (Playwright's Chromium, Edge or Chrome), like md2jpg itself.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { after, before, describe, test } from 'node:test';
import { readExifDate } from '../md2jpg.mjs';

const SCRIPT = fileURLToPath(new URL('../md2jpg.mjs', import.meta.url));
const run = promisify(execFile);

// run md2jpg; returns { code, stdout, stderr } instead of throwing for exit code ≠ 0
async function md2jpg(args, cwd) {
  const env = { ...process.env, TZ: 'Europe/Vienna' };
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, ...args], { cwd, env, timeout: 120_000 });
    return { code: 0, stdout, stderr };
  } catch (e) {
    if (typeof e.code !== 'number') throw e;
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

// Minimal PNG decoder (8-bit RGB/RGBA, not interlaced – how Chromium writes screenshots)
function decodePng(buf) {
  assert.equal(buf.toString('latin1', 1, 4), 'PNG', 'not a PNG file');
  let pos = 8;
  let width, height, channels;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, '8 bit only');
      channels = { 2: 3, 6: 4 }[data[9]];
      assert.ok(channels, `color type ${data[9]} not supported`);
      assert.equal(data[12], 0, 'no interlacing');
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let p;
      if (filter === 0) p = 0;
      else if (filter === 1) p = a;
      else if (filter === 2) p = b;
      else if (filter === 3) p = (a + b) >> 1;
      else {
        const e = a + b - c;
        const pa = Math.abs(e - a), pb = Math.abs(e - b), pc = Math.abs(e - c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = (v + p) & 0xff;
    }
  }
  // rows containing anything other than the white background (light theme)
  const inkRows = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * stride + x * channels;
      if (px[i] < 200 || px[i + 1] < 200 || px[i + 2] < 200) { inkRows.push(y); break; }
    }
  }
  return { width, height, inkRows };
}

const exifOf = async (file) => readExifDate(await readFile(file));
const exists = (file) => stat(file).then(() => true, () => false);

describe('md2jpg CLI', { concurrency: false }, () => {
  let dir;
  before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'md2jpg-cli-')); });
  after(() => rm(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);

  test('--help', async () => {
    const r = await md2jpg(['--help'], dir);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /--migrate/);
  });

  test('--version prints the version from package.json', async () => {
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const r = await md2jpg(['--version'], dir);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), version);
  });

  test('short file: one JPEG, EXIF date from the front matter', async () => {
    await writeFile(file('short.md'),
      '---\ndate: 2024-05-01 12:34:56\ntimezone: America/New_York\n---\n# Short\n\n- [x] list\n\n```js\nconst a = 1;\n```\n');
    const r = await md2jpg(['short.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(await exifOf(file('short.jpg')), { stamp: '2024:05:01 12:34:56', offset: '-04:00' });
  });

  test('no front matter: file modification time in TZ', async () => {
    await writeFile(file('old.md'), '# Old\n');
    await utimes(file('old.md'), new Date(), new Date(Date.UTC(2023, 0, 10, 9, 0, 0)));
    const r = await md2jpg(['old.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(await exifOf(file('old.jpg')), { stamp: '2023:01:10 10:00:00', offset: '+01:00' });
  });

  test('Mermaid is rendered, a syntax error is only a warning', async () => {
    await writeFile(file('mermaid.md'), '```mermaid\nflowchart LR\n  A --> B\n```\n\n```mermaid\nflowchart LR\n  A -->\n```\n');
    const r = await md2jpg(['mermaid.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /WARNING: Mermaid/);
    assert.ok(await exists(file('mermaid.jpg')));
  });

  test('heading with 45 lines: two pages of equal size, heading not alone', async () => {
    const lines = Array.from({ length: 45 }, (_, i) => `Line ${i + 1} with some text`).join('  \n');
    await writeFile(file('pages.md'), `Introduction.\n\n## Heading\n\n${lines}\n`);
    const r = await md2jpg(['pages.md', '-s', '1', '--png', '-t', 'light'], dir);
    assert.equal(r.code, 0, r.stderr);
    const pages = (await readdir(dir)).filter((f) => /^pages-\d+\.png$/.test(f)).sort();
    assert.deepEqual(pages, ['pages-01.png', 'pages-02.png']);
    const [p1, p2] = await Promise.all(pages.map(async (f) => decodePng(await readFile(file(f)))));
    assert.deepEqual([p1.width, p1.height], [900, 1273]);
    assert.deepEqual([p2.width, p2.height], [900, 1273]);
    // page 1 is at least 60 % filled (the old bug: only the heading at the top)
    assert.ok(p1.inkRows.at(-1) > p1.height * 0.6, `page 1 ends at ${p1.inkRows.at(-1)} px`);
    assert.ok(p2.inkRows.length > 0);
  });

  test('manual breaks and cleanup of old pages', async () => {
    await writeFile(file('breaks.md'), '# A\n\n<!-- pagebreak -->\n\n# B\n\n\\newpage\n\n# C\n');
    let r = await md2jpg(['breaks.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(await exists(file('breaks-03.jpg')));
    // every page carries the same EXIF date
    assert.deepEqual(await exifOf(file('breaks-01.jpg')), await exifOf(file('breaks-03.jpg')));

    await writeFile(file('breaks.md'), '# Only one page left\n');
    r = await md2jpg(['breaks.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    const left = (await readdir(dir)).filter((f) => f.startsWith('breaks') && f.endsWith('.jpg'));
    assert.deepEqual(left, ['breaks.jpg']);
  });

  test('-p 0 writes one tall image, --png has no EXIF', async () => {
    const r = await md2jpg(['pages.md', '-s', '1', '--png', '-p', '0', '-o', 'tall'], dir);
    assert.equal(r.code, 0, r.stderr);
    const buf = await readFile(path.join(dir, 'tall', 'pages.png'));
    assert.ok(decodePng(buf).height > 1273);
    assert.equal(readExifDate(buf), null);
  });

  test('folder with -o: structure kept, one failing file does not stop the run', async () => {
    const src = file('docs');
    await mkdir(path.join(src, 'sub'), { recursive: true });
    await writeFile(path.join(src, 'ok.md'), '# Ok\n');
    await writeFile(path.join(src, 'sub', 'also.md'), '# Also ok\n');
    await writeFile(path.join(src, 'broken.md'), '---\ntimezone: Mars/Olympus\n---\n# X\n');
    const r = await md2jpg(['docs', '-o', 'out', '-s', '1'], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /ERROR in .*broken\.md: unknown time zone/);
    assert.match(r.stdout, /2 of 3 file\(s\) rendered/);
    assert.ok(await exists(path.join(dir, 'out', 'ok.jpg')));
    assert.ok(await exists(path.join(dir, 'out', 'sub', 'also.jpg')));
  });

  test('--migrate: date from the JPEG into the front matter, modification time kept', async () => {
    const mtime = new Date(Date.UTC(2022, 11, 24, 17, 0, 0)); // 18:00 Vienna
    await writeFile(file('note.md'), '# Note\r\n\r\nText\r\n');
    await utimes(file('note.md'), mtime, mtime);
    let r = await md2jpg(['note.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    await utimes(file('note.md'), mtime, new Date(Date.UTC(2025, 0, 1))); // edited later

    r = await md2jpg(['--migrate', 'note.md', '-n'], dir);
    assert.match(r.stdout, /\[dry run\] note\.md: date: 2022-12-24T18:00:00, timezone: Europe\/Vienna/);
    assert.equal(await readFile(file('note.md'), 'utf8'), '# Note\r\n\r\nText\r\n');

    const before = (await stat(file('note.md'))).mtimeMs;
    r = await md2jpg(['--migrate', 'note.md'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await readFile(file('note.md'), 'utf8'),
      '---\r\ndate: 2022-12-24T18:00:00\r\ntimezone: Europe/Vienna\r\n---\r\n# Note\r\n\r\nText\r\n');
    assert.equal((await stat(file('note.md'))).mtimeMs, before);

    r = await md2jpg(['--migrate', 'note.md'], dir);
    assert.match(r.stdout, /0 changed, 1 unchanged/);

    // rendering again gives the same date as before
    r = await md2jpg(['note.md', '-s', '1'], dir);
    assert.deepEqual(await exifOf(file('note.jpg')), { stamp: '2022:12:24 18:00:00', offset: '+01:00' });
  });

  test('--migrate: JPEG with a foreign offset, missing JPEG, wrong time zone', async () => {
    await writeFile(file('india.md'), '---\ndate: 2024-05-01T12:34:56+05:30\n---\n# India\n');
    let r = await md2jpg(['india.md', '-s', '1'], dir);
    assert.equal(r.code, 0, r.stderr);
    await writeFile(file('india.md'), '# India\n');
    await writeFile(file('noimage.md'), '# No image\n');

    r = await md2jpg(['--migrate', 'india.md', 'noimage.md'], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await readFile(file('india.md'), 'utf8'), '---\ndate: 2024-05-01T12:34:56+05:30\n---\n# India\n');
    assert.match(r.stdout, /noimage\.md: skipped – no noimage\.jpg/);

    r = await md2jpg(['--migrate', 'india.md', '--timezone', 'Foo/Bar'], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown time zone/);
  });
});
