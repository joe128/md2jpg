#!/usr/bin/env node
// Renders Markdown files as JPEG: Markdown -> HTML (GitHub style, highlighting, Mermaid)
// -> screenshot with Playwright/Chromium. JPEGs get "date" from the front matter, or the
// Markdown file's modification time, as EXIF DateTimeOriginal.
//
//   node md2jpg.mjs note.md                      -> note.jpg next to it
//   node md2jpg.mjs note.md a.md -o ~/images     -> ~/images/note.jpg, ~/images/a.jpg
//   node md2jpg.mjs docs/ -o out/                -> out/<subfolders>/<name>.jpg
//
// Options: node md2jpg.mjs --help

import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import hljs from 'highlight.js';
import { Marked } from 'marked';
import { markedHighlight } from 'marked-highlight';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const asset = (p) => require.resolve(p);
const VERSION = require('./package.json').version;

const HELP = `md2jpg – Markdown to JPEG

Usage: md2jpg <file.md|folder> [...] [options]

  -o, --out <folder>   target folder (default: next to the source file). For folder
                       inputs the subfolder structure is kept.
  -t, --theme <name>   dark | light (default: dark)
  -w, --width <px>     page width in CSS pixels (default: 900)
  -s, --scale <n>      pixel density, 2 = sharp on HiDPI (default: 2)
  -q, --quality <n>    JPEG quality 1–100 (default: 90)
      --css <file>     additional stylesheet (overrides the theme)
      --browser <b>    auto | chromium | msedge | chrome (default: auto)
  -p, --page-height <px>
                       page height in CSS pixels; longer documents are split into
                       <name>-01.jpg, <name>-02.jpg, ...
                       (default: A4 ratio of the width, 0 = never split)
      --png            write PNG instead of JPEG (no EXIF)
  -v, --version        show the version
  -h, --help           this help

Migration (renders nothing): md2jpg --migrate <file.md|folder> [...] [options]
  Reads DateTimeOriginal from the matching <name>.jpg or <name>-01.jpg (next to the file
  or in --out) and writes it to the front matter as "date", plus "timezone" if missing.
      --timezone <tz>  time zone to write (default: Europe/Vienna)
      --force          overwrite an existing "date" (default: keep it)
  -n, --dry-run        only show what would change, write nothing

Manual page break in the Markdown: a line <!-- pagebreak --> or \\newpage
`;

const THEMES = {
  dark: {
    markdown: 'github-markdown-css/github-markdown-dark.css',
    code: 'highlight.js/styles/github-dark.css',
    background: '#0d1117',
    mermaid: 'dark',
  },
  light: {
    markdown: 'github-markdown-css/github-markdown-light.css',
    code: 'highlight.js/styles/github.css',
    background: '#ffffff',
    mermaid: 'default',
  },
};

const SKIP_DIRS = new Set(['node_modules', '.git', '@eaDir', '#recycle']);
const PAGEBREAK = '<div class="md2jpg-pagebreak"></div>';

function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      theme: { type: 'string', short: 't', default: 'dark' },
      width: { type: 'string', short: 'w', default: '900' },
      scale: { type: 'string', short: 's', default: '2' },
      quality: { type: 'string', short: 'q', default: '90' },
      css: { type: 'string' },
      browser: { type: 'string', default: 'auto' },
      'page-height': { type: 'string', short: 'p' },
      png: { type: 'boolean', default: false },
      migrate: { type: 'boolean', default: false },
      timezone: { type: 'string' },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', short: 'n', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });
  if (values.version) {
    console.log(VERSION);
    process.exit(0);
  }
  if (values.help || positionals.length === 0) {
    process.stdout.write(HELP);
    process.exit(values.help ? 0 : 2);
  }
  const fail = (msg) => { console.error(`ERROR: ${msg}`); process.exit(2); };
  if (!THEMES[values.theme]) fail(`unknown theme '${values.theme}' (dark | light)`);
  const width = Number(values.width);
  const scale = Number(values.scale);
  const quality = Number(values.quality);
  if (!(width >= 200 && width <= 4000)) fail('--width must be between 200 and 4000');
  if (!(scale > 0 && scale <= 4)) fail('--scale must be between 0 and 4');
  if (!(Number.isInteger(quality) && quality >= 1 && quality <= 100)) fail('--quality must be 1–100');
  if (!['auto', 'chromium', 'msedge', 'chrome'].includes(values.browser)) fail(`unknown browser '${values.browser}'`);
  const pageHeight = values['page-height'] === undefined ? Math.round((width * 297) / 210) : Number(values['page-height']);
  if (!(pageHeight === 0 || (pageHeight >= 300 && pageHeight <= 20000))) fail('--page-height must be 0 or 300–20000');
  return { ...values, width, scale, quality, pageHeight, inputs: positionals };
}

// resolve inputs: [{ src, dest }]
async function collectJobs(inputs, outDir, ext) {
  const jobs = [];
  const target = (file, base) => {
    const name = path.basename(file).replace(/\.(md|markdown)$/i, '') + ext;
    if (!outDir) return path.join(path.dirname(file), name);
    const rel = base ? path.relative(base, path.dirname(file)) : '';
    return path.join(outDir, rel, name);
  };

  async function walk(dir, base) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) await walk(full, base);
      } else if (/\.(md|markdown)$/i.test(entry.name)) {
        jobs.push({ src: full, dest: target(full, base) });
      }
    }
  }

  for (const input of inputs) {
    const abs = path.resolve(input);
    let info;
    try {
      info = await stat(abs);
    } catch {
      throw new Error(`not found: ${input}`);
    }
    if (info.isDirectory()) await walk(abs, abs);
    else jobs.push({ src: abs, dest: target(abs, null) });
  }
  return jobs;
}

function createMarked() {
  const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const marked = new Marked(
    markedHighlight({
      emptyLangClass: 'hljs',
      langPrefix: 'hljs language-',
      highlight(code, lang) {
        if (lang === 'mermaid') return code;
        const language = hljs.getLanguage(lang) ? lang : 'plaintext';
        return hljs.highlight(code, { language }).value;
      },
    }),
  );
  // keep Mermaid blocks raw, they are rendered in the browser
  marked.use({
    gfm: true,
    renderer: {
      code(token) {
        return token.lang === 'mermaid' ? `<pre class="mermaid">${escape(token.text)}</pre>\n` : false;
      },
      // manual page breaks: <!-- pagebreak --> or \newpage / \pagebreak on a line of its own
      html(token) {
        return /^<!--\s*page-?break\s*-->\s*$/i.test(token.text) ? `${PAGEBREAK}\n` : false;
      },
      paragraph(token) {
        return /^\\(newpage|pagebreak)$/.test(token.text.trim()) ? `${PAGEBREAK}\n` : false;
      },
    },
  });
  return marked;
}

// Split off YAML front matter; only simple top-level keys ("key: value") are read,
// lists and objects are ignored.
function splitFrontMatter(text) {
  text = text.replace(/^﻿/, ''); // BOM
  const m = text.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of (m[1] ?? '').split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*?)[ \t]*$/);
    if (!kv) continue;
    let value = kv[2];
    const quoted = value.match(/^"(.*)"$|^'(.*)'$/);
    if (quoted) value = quoted[1] ?? quoted[2];
    else value = value.replace(/\s+#.*$/, '');
    meta[kv[1].toLowerCase()] = value;
  }
  return { meta, body: text.slice(m[0].length) };
}

async function buildHtml(marked, md, file, theme, extraCss, width) {
  const body = await marked.parse(md);
  const t = THEMES[theme];
  const css = [
    await readFile(asset(t.markdown), 'utf8'),
    await readFile(asset(t.code), 'utf8'),
    `html, body { margin: 0; background: ${t.background}; }
     #page { box-sizing: border-box; width: ${width}px; padding: 48px 56px; background: ${t.background}; }
     .markdown-body { background: transparent; }
     .markdown-body pre.mermaid { background: transparent; text-align: center; padding: 0; }
     .markdown-body img { background: transparent; }
     .markdown-body li:has(> input[type=checkbox]) { list-style: none; }
     .markdown-body li > input[type=checkbox] { margin: 0 0.4em 0.2em -1.4em; vertical-align: middle; }
     .md2jpg-pagebreak { height: 0; margin: 0 !important; }
     #viewport.paged { overflow: hidden; }`,
    extraCss ?? '',
  ].join('\n');
  // <base> = the source file's folder -> relative images work
  const base = pathToFileURL(path.dirname(file) + path.sep).href;
  return `<!doctype html>
<html><head><meta charset="utf-8"><base href="${base}">
<style>${css}</style></head>
<body><div id="page"><div id="viewport"><article class="markdown-body">${body}</article></div></div></body></html>`;
}

async function launchBrowser(choice) {
  const order = choice === 'auto' ? ['chromium', 'msedge', 'chrome'] : [choice];
  const errors = [];
  for (const name of order) {
    try {
      const browser = await chromium.launch(name === 'chromium' ? {} : { channel: name });
      console.log(`Browser: ${name} ${browser.version()}`);
      return browser;
    } catch (e) {
      errors.push(`${name}: ${e.message.split('\n')[0]}`);
    }
  }
  throw new Error(`no browser could be started – 'npm run browser' installs Chromium\n  ${errors.join('\n  ')}`);
}

// --- EXIF: date (front matter or modification time) as DateTimeOriginal ---------------------
// Minimal TIFF/EXIF (little endian): IFD0 with DateTime + pointer to the Exif IFD,
// Exif IFD with ExifVersion, DateTimeOriginal/-Digitized and the time zone offsets.

const ASCII = 2;
const LONG = 4;
const UNDEFINED = 7;

// Time zone: IANA name ("Europe/Vienna"), "UTC"/"Z" or a fixed offset ("+02:00", "+0200").
// Returns a function: UTC milliseconds -> offset in minutes. null = the machine's local time.
function parseZone(value) {
  if (!value) return null;
  const fixed = value.match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2}):?(\d{2})?$/i);
  if (fixed) {
    const min = (Number(fixed[2]) * 60 + Number(fixed[3] ?? 0)) * (fixed[1] === '-' ? -1 : 1);
    return () => min;
  }
  if (/^(UTC|GMT|Z)$/i.test(value)) return () => 0;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: value, timeZoneName: 'longOffset' });
  } catch {
    throw new Error(`unknown time zone: "${value}"`);
  }
  return (ms) => {
    const name = fmt.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName').value; // "GMT+02:00"
    const m = name.match(/([+-])(\d{2}):(\d{2})/);
    return m ? (Number(m[2]) * 60 + Number(m[3])) * (m[1] === '-' ? -1 : 1) : 0;
  };
}

const localZone = (ms) => -new Date(ms).getTimezoneOffset();

// wall time (computed as UTC ms) in a zone -> real instant; twice because of DST transitions
function wallToInstant(wallMs, zone) {
  let inst = wallMs - zone(wallMs) * 60000;
  inst = wallMs - zone(inst) * 60000;
  return inst;
}

// Date from the front matter: "2024-05-01", "2024-05-01 12:34", "2024-05-01T12:34:56+02:00",
// also EXIF style "2024:05:01 12:34:56". Result: wall time as UTC ms + explicit offset, if any.
function parseDate(value) {
  const m = value.match(
    /^(\d{4})[-:](\d{2})[-:](\d{2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) throw new Error(`invalid date in front matter: "${value}" (expected e.g. 2024-05-01 12:34:56)`);
  const [, y, mo, d, h = 0, mi = 0, s = 0, off] = m;
  const wallMs = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const check = new Date(wallMs);
  if (check.getUTCMonth() !== +mo - 1 || check.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) {
    throw new Error(`invalid date in front matter: "${value}"`);
  }
  return { wallMs, offset: off ? parseZone(off.toUpperCase() === 'Z' ? 'UTC' : off)(0) : null };
}

// Timestamp for EXIF: "date"/"timezone" from the front matter, otherwise the file's mtime
//  - date with offset (…+02:00) -> exactly that instant; converted to timezone if set
//  - date without offset        -> wall time as written, offset from timezone or the machine
//  - no date                    -> mtime, shown in timezone or in the machine's time
function exifTime(meta, mtime) {
  const zone = parseZone(meta.timezone ?? meta.tz);
  let instant;
  if (meta.date) {
    const { wallMs, offset } = parseDate(meta.date);
    if (offset === null) instant = wallToInstant(wallMs, zone ?? localZone);
    else if (zone === null) return exifStamp(wallMs, offset); // wall time and offset as written
    else instant = wallMs - offset * 60000;
  } else {
    instant = mtime.getTime();
  }
  const offset = (zone ?? localZone)(instant);
  return exifStamp(instant + offset * 60000, offset);
}

function exifStamp(wallMs, offsetMin) {
  const p = (n) => String(n).padStart(2, '0');
  const w = new Date(wallMs);
  const abs = Math.abs(offsetMin);
  return {
    stamp: `${w.getUTCFullYear()}:${p(w.getUTCMonth() + 1)}:${p(w.getUTCDate())} ` +
      `${p(w.getUTCHours())}:${p(w.getUTCMinutes())}:${p(w.getUTCSeconds())}`,
    offset: `${offsetMin < 0 ? '-' : '+'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`,
  };
}

// IFD at position offset (relative to the TIFF header); values > 4 bytes follow right after it
function buildIfd(entries, offset) {
  const head = Buffer.alloc(2 + entries.length * 12 + 4);
  const data = [];
  let dataOffset = offset + head.length;
  head.writeUInt16LE(entries.length, 0);
  entries.forEach((e, i) => {
    const p = 2 + i * 12;
    head.writeUInt16LE(e.tag, p);
    head.writeUInt16LE(e.type, p + 2);
    head.writeUInt32LE(e.count, p + 4);
    if (e.value.length <= 4) {
      e.value.copy(head, p + 8);
    } else {
      head.writeUInt32LE(dataOffset, p + 8);
      const value = e.value.length % 2 ? Buffer.concat([e.value, Buffer.alloc(1)]) : e.value;
      data.push(value);
      dataOffset += value.length;
    }
  });
  return Buffer.concat([head, ...data]);
}

function buildExif({ stamp, offset }) {
  const ascii = (tag, s) => ({ tag, type: ASCII, count: s.length + 1, value: Buffer.from(s + '\0', 'ascii') });
  const long = (tag, n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return { tag, type: LONG, count: 1, value: b }; };

  const ifd0 = (exifPointer) => buildIfd([ascii(0x0132, stamp), long(0x8769, exifPointer)], 8);
  const exifIfdOffset = 8 + ifd0(0).length;
  const exifIfd = buildIfd([
    { tag: 0x9000, type: UNDEFINED, count: 4, value: Buffer.from('0232', 'ascii') }, // ExifVersion
    ascii(0x9003, stamp), // DateTimeOriginal
    ascii(0x9004, stamp), // DateTimeDigitized
    ascii(0x9010, offset), // OffsetTime
    ascii(0x9011, offset), // OffsetTimeOriginal
    ascii(0x9012, offset), // OffsetTimeDigitized
  ], exifIfdOffset);

  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]); // "II", 42, IFD0 at 8
  return Buffer.concat([header, ifd0(exifIfdOffset), exifIfd]);
}

// insert the APP1 segment after SOI, or after a JFIF APP0
function insertExif(jpeg, tiff) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('screenshot is not a JPEG');
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(payload.length + 2, 2);
  let pos = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) pos = 4 + jpeg.readUInt16BE(4);
  return Buffer.concat([jpeg.subarray(0, pos), app1, payload, jpeg.subarray(pos)]);
}

async function render(context, htmlFile, theme, dest, date, opts) {
  const page = await context.newPage();
  const warnings = [];
  page.on('pageerror', (e) => warnings.push(e.message));
  try {
    await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'load' });
    if (await page.locator('pre.mermaid').count()) {
      await page.addScriptTag({ path: asset('mermaid/dist/mermaid.min.js') });
      const err = await page.evaluate(async (mTheme) => {
        window.mermaid.initialize({ startOnLoad: false, theme: mTheme, securityLevel: 'strict' });
        try {
          await window.mermaid.run({ querySelector: 'pre.mermaid' });
          return null;
        } catch (e) {
          return String(e?.message ?? e);
        }
      }, THEMES[theme].mermaid);
      if (err) warnings.push(`Mermaid: ${err.split('\n')[0]}`);
    }
    await page.evaluate(() => document.fonts.ready);

    // content space per page = page height minus the padding of #page
    const chrome = await page.evaluate(() =>
      document.getElementById('page').offsetHeight - document.getElementById('viewport').offsetHeight);
    const avail = opts.pageHeight ? opts.pageHeight - chrome : Infinity;
    if (opts.pageHeight) {
      // scale down images and diagrams taller than a page instead of cutting them
      await page.addStyleTag({
        content: `.markdown-body img, .markdown-body pre.mermaid svg { max-height: ${Math.floor(avail * 0.9)}px; }`,
      });
    }
    const ranges = await page.evaluate(findPageRanges, avail);
    const files = pageFiles(dest, ranges.length);

    await mkdir(path.dirname(dest), { recursive: true });
    for (const [i, [top, bottom]] of ranges.entries()) {
      if (ranges.length > 1) {
        // all pages have the same height; only the [top, bottom] part of the article is visible
        await page.evaluate(({ top, height, pageHeight }) => {
          const viewport = document.getElementById('viewport');
          document.getElementById('page').style.height = `${pageHeight}px`;
          viewport.classList.add('paged');
          viewport.style.height = `${height}px`;
          viewport.firstElementChild.style.transform = `translateY(${-top}px)`;
          // whole pixels: a subpixel offset would show remains of the next line at the edge
        }, { top: Math.floor(top), height: Math.floor(bottom) - Math.floor(top), pageHeight: opts.pageHeight });
      }
      if (opts.png) {
        await page.locator('#page').screenshot({ path: files[i], type: 'png' });
      } else {
        const jpeg = await page.locator('#page').screenshot({ type: 'jpeg', quality: opts.quality });
        await writeFile(files[i], insertExif(jpeg, buildExif(date)));
      }
    }
    await removeStalePages(dest, files);
    return { warnings, files };
  } finally {
    await page.close();
  }
}

// Runs in the browser: splits the article into ranges [top, bottom] of at most avail pixels.
// Prefers breaks between blocks (paragraph, heading, table, ...), keeps headings with the
// following block and splits blocks that are too tall at list items, table rows or text lines.
function findPageRanges(avail) {
  const article = document.querySelector('article');
  const base = article.getBoundingClientRect().top;
  const top = (el) => el.getBoundingClientRect().top - base;
  const total = article.getBoundingClientRect().height;

  const forced = [...article.querySelectorAll('.md2jpg-pagebreak')].map(top);
  const blocks = [...article.children].filter((el) => !el.classList.contains('md2jpg-pagebreak'));
  const coarse = blocks.slice(1).map((el, i) => {
    const prev = blocks[i];
    // heading right before -> rather break before the heading
    return { y: top(el), alt: /^H[1-6]$/.test(prev.tagName) ? top(prev) : null };
  });
  const fine = [...article.querySelectorAll('li, tr')].map(top);
  // code and paragraph lines: measure the actual text lines and cut in the gap between two
  // lines (so long paragraphs and code blocks can span pages)
  for (const el of article.querySelectorAll('pre:not(.mermaid), p, blockquote, dd')) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [];
    for (const r of range.getClientRects()) {
      if (r.height === 0) continue;
      const line = lines.find((l) => Math.abs(l.top - r.top) < r.height / 2);
      if (line) line.bottom = Math.max(line.bottom, r.bottom);
      else lines.push({ top: r.top, bottom: r.bottom });
    }
    lines.sort((a, b) => a.top - b.top);
    for (let k = 1; k < lines.length; k++) fine.push((lines[k - 1].bottom + lines[k].top) / 2 - base);
  }

  const ranges = [];
  let y0 = 0;
  for (;;) {
    const limit = y0 + avail;
    const inRange = (y) => y > y0 + 1 && y <= limit && y < total - 1;
    const manual = forced.find(inRange);
    if (manual === undefined && total - y0 <= avail) break;
    let cut;
    if (manual !== undefined) {
      cut = manual;
    } else {
      const c = coarse
        .map(({ y, alt }) => (inRange(y) ? (alt !== null && alt > y0 + 1 ? alt : y) : null))
        .filter((y) => y !== null)
        .reduce((a, b) => Math.max(a, b), -1);
      const f = fine.filter(inRange).reduce((a, b) => Math.max(a, b), -1);
      if (c >= y0 + avail * 0.6) cut = c; // good block break
      else if (f > 0) cut = Math.max(f, c); // large block: split at a line/list item
      else if (c > 0) cut = c;
      else cut = limit; // nothing suitable (e.g. a huge image): hard cut
    }
    ranges.push([y0, cut]);
    y0 = cut;
  }
  ranges.push([y0, total]);
  return ranges;
}

// note.jpg for one page, otherwise note-01.jpg, note-02.jpg, ...
function pageFiles(dest, count) {
  if (count === 1) return [dest];
  const { dir, name, ext } = path.parse(dest);
  const digits = Math.max(2, String(count).length);
  return Array.from({ length: count }, (_, i) => path.join(dir, `${name}-${String(i + 1).padStart(digits, '0')}${ext}`));
}

// remove page images of an earlier run that no longer exist
async function removeStalePages(dest, files) {
  const { dir, name, ext } = path.parse(dest);
  const keep = new Set(files.map((f) => path.basename(f)));
  const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped(name)}(-\\d{2,})?${escaped(ext)}$`);
  for (const entry of await readdir(dir)) {
    if (pattern.test(entry) && !keep.has(entry)) await rm(path.join(dir, entry), { force: true });
  }
}

// --- Migration: copy DateTimeOriginal of existing JPEGs into the front matter ---------------

// DateTimeOriginal (else DateTime) and OffsetTimeOriginal (else OffsetTime) from a JPEG;
// reads any EXIF data (II/MM), not only md2jpg's. null = no date found.
function readExifDate(jpeg) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= jpeg.length && jpeg[pos] === 0xff) {
    const marker = jpeg[pos + 1];
    if (marker === 0xda || marker === 0xd9) break; // image data starts
    const len = jpeg.readUInt16BE(pos + 2);
    if (marker === 0xe1 && jpeg.toString('latin1', pos + 4, pos + 10) === 'Exif\0\0') {
      try {
        return parseTiffDate(jpeg.subarray(pos + 10, pos + 2 + len));
      } catch {
        return null;
      }
    }
    pos += 2 + len;
  }
  return null;
}

function parseTiffDate(t) {
  const le = t.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const readIfd = (offset) => {
    const tags = new Map();
    const n = u16(offset);
    for (let i = 0; i < n; i++) {
      const e = offset + 2 + i * 12;
      tags.set(u16(e), { type: u16(e + 2), count: u32(e + 4), pos: e + 8 });
    }
    return tags;
  };
  const ascii = (tags, tag) => {
    const e = tags?.get(tag);
    if (!e || e.type !== ASCII) return null;
    const start = e.count <= 4 ? e.pos : u32(e.pos);
    return t.toString('latin1', start, start + e.count).replace(/\0.*$/s, '').trim() || null;
  };
  const ifd0 = readIfd(u32(4));
  const exif = ifd0.has(0x8769) ? readIfd(u32(ifd0.get(0x8769).pos)) : null;
  const stamp = ascii(exif, 0x9003) ?? ascii(ifd0, 0x0132);
  if (!stamp || !/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp)) return null;
  return { stamp, offset: ascii(exif, 0x9011) ?? ascii(exif, 0x9010) };
}

// Write date/timezone into the front matter (or create a block). An existing "date" is kept
// unless force, an existing "timezone"/"tz" always. Line endings and BOM are preserved.
function setFrontMatter(text, date, timezone, force) {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const src = text.slice(bom.length);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const m = src.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?(---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  const lines = m && m[1] !== undefined ? m[1].split(/\r?\n/) : [];
  const changes = [];

  const di = lines.findIndex((l) => /^date[ \t]*:/i.test(l));
  if (di < 0) {
    lines.unshift(`date: ${date}`);
    changes.push(`date: ${date}`);
  } else if (force && splitFrontMatter(`---\n${lines[di]}\n---\n`).meta.date !== date) {
    lines[di] = `date: ${date}`;
    changes.push(`date: ${date} (replaced)`);
  }
  if (timezone && !lines.some((l) => /^(timezone|tz)[ \t]*:/i.test(l))) {
    lines.splice(lines.findIndex((l) => /^date[ \t]*:/i.test(l)) + 1, 0, `timezone: ${timezone}`);
    changes.push(`timezone: ${timezone}`);
  }
  const rest = m ? src.slice(m[0].length) : src;
  const block = `---${eol}${lines.join(eol)}${eol}${m ? m[2] : '---'}${eol}`;
  return { text: bom + block + rest, changes };
}

async function migrate(jobs, opts) {
  const timezone = opts.timezone ?? 'Europe/Vienna';
  parseZone(timezone); // throws for an unknown zone
  const show = (p) => path.relative(process.cwd(), p) || p;
  const tag = opts['dry-run'] ? '[dry run] ' : '';
  const count = { changed: 0, same: 0, nojpg: 0, errors: 0 };

  for (const job of jobs) {
    try {
      // matching JPEG: <name>.jpg or, for pages, <name>-01.jpg (same place as rendering writes it)
      const candidates = [job.dest, job.dest.replace(/\.jpg$/i, '-01.jpg')];
      let jpgFile = null;
      for (const c of candidates) {
        if (await stat(c).then((s) => s.isFile(), () => false)) { jpgFile = c; break; }
      }
      if (!jpgFile) {
        count.nojpg++;
        console.log(`${show(job.src)}: skipped – no ${path.basename(job.dest)}`);
        continue;
      }
      const exif = readExifDate(await readFile(jpgFile));
      if (!exif) {
        count.nojpg++;
        console.log(`${show(job.src)}: skipped – ${path.basename(jpgFile)} has no EXIF date`);
        continue;
      }
      const date = exif.stamp.replace(/^(\d{4}):(\d{2}):(\d{2}) /, '$1-$2-$3T');
      const info = await stat(job.src);
      const original = await readFile(job.src, 'utf8');
      let { text, changes } = setFrontMatter(original, date, timezone, opts.force);
      if (changes.length === 0) {
        count.same++;
        console.log(`${show(job.src)}: unchanged (date and timezone present)`);
        continue;
      }
      // Does the new front matter give the same EXIF date as the JPEG? If the JPEG's offset does
      // not match the time zone, write the date with the offset and no timezone.
      const same = (t) => {
        const r = exifTime(splitFrontMatter(t).meta, info.mtime);
        return r.stamp === exif.stamp && (!exif.offset || r.offset === exif.offset);
      };
      let warn = '';
      if (changes.some((c) => c.startsWith('date')) && !same(text)) {
        const alt = /^[+-]\d{2}:\d{2}$/.test(exif.offset ?? '')
          ? setFrontMatter(original, date + exif.offset, null, opts.force) : null;
        if (alt && same(alt.text)) {
          ({ text, changes } = alt);
          changes.push(`no timezone, because the JPEG offset ${exif.offset} does not match ${timezone}`);
        } else {
          const r = exifTime(splitFrontMatter(text).meta, info.mtime);
          warn = `  WARNING: JPEG has ${exif.stamp} ${exif.offset ?? ''}, the front matter gives ${r.stamp} ${r.offset}`;
        }
      }
      if (!opts['dry-run']) {
        await writeFile(job.src, text);
        await utimes(job.src, info.atime, info.mtime); // keep the note's modification time
      }
      count.changed++;
      console.log(`${tag}${show(job.src)}: ${changes.join(', ')}  (from ${path.basename(jpgFile)})`);
      if (warn) console.warn(warn);
    } catch (e) {
      count.errors++;
      console.error(`ERROR in ${job.src}: ${e.message}`);
    }
  }
  console.log(`\n${tag}${count.changed} changed, ${count.same} unchanged, ` +
    `${count.nojpg} without JPEG/date, ${count.errors} errors`);
  return count.errors ? 1 : 0;
}

async function main() {
  const opts = parseOptions();
  const ext = opts.png && !opts.migrate ? '.png' : '.jpg';
  const jobs = await collectJobs(opts.inputs, opts.out && path.resolve(opts.out), ext);
  if (jobs.length === 0) {
    console.error('No Markdown files found.');
    process.exit(1);
  }
  if (opts.migrate) process.exit(await migrate(jobs, opts));
  const extraCss = opts.css ? await readFile(opts.css, 'utf8') : null;
  const marked = createMarked();

  const browser = await launchBrowser(opts.browser);
  const context = await browser.newContext({
    viewport: { width: opts.width, height: 800 },
    deviceScaleFactor: opts.scale,
    colorScheme: opts.theme,
  });
  const tmp = await mkdtemp(path.join(tmpdir(), 'md2jpg-'));
  let errors = 0;
  try {
    for (const [i, job] of jobs.entries()) {
      const htmlFile = path.join(tmp, `${i}.html`);
      try {
        const { meta, body } = splitFrontMatter(await readFile(job.src, 'utf8'));
        const { mtime } = await stat(job.src);
        const time = exifTime(meta, mtime);
        await writeFile(htmlFile, await buildHtml(marked, body, job.src, opts.theme, extraCss, opts.width));
        const { warnings, files } = await render(context, htmlFile, opts.theme, job.dest, time, opts);
        const show = (p) => path.relative(process.cwd(), p) || p;
        const pages = files.length > 1 ? ` … ${path.basename(files.at(-1))} (${files.length} pages)` : '';
        console.log(`${show(job.src)} -> ${show(files[0])}${pages}`);
        for (const w of warnings) console.warn(`  WARNING: ${w}`);
      } catch (e) {
        errors++;
        console.error(`ERROR in ${job.src}: ${e.message}`);
      }
    }
  } finally {
    await browser.close();
    await rm(tmp, { recursive: true, force: true });
  }
  console.log(`\n${jobs.length - errors} of ${jobs.length} file(s) rendered`);
  process.exit(errors ? 1 : 0);
}

// pure functions for the unit tests (test/unit.test.mjs)
export {
  buildExif, collectJobs, exifTime, insertExif, pageFiles, parseDate, parseZone, readExifDate,
  setFrontMatter, splitFrontMatter,
};

// only run as a program, not when imported by the tests (realpath because of npm bin links)
const invoked = process.argv[1] && realpathSync(path.resolve(process.argv[1]));
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
}
