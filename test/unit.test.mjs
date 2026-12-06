// Unit tests of the pure functions (no browser): node --test
// Local time fixed to Vienna, so "the machine's time" is the same everywhere (CI runs in UTC).
process.env.TZ = 'Europe/Vienna';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  buildExif, collectJobs, exifTime, insertExif, pageFiles, parseDate, parseZone, readExifDate,
  setFrontMatter, splitFrontMatter,
} from '../md2jpg.mjs';

const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

describe('splitFrontMatter', () => {
  test('text without front matter stays unchanged', () => {
    assert.deepEqual(splitFrontMatter('# Title\n\nText\n'), { meta: {}, body: '# Title\n\nText\n' });
  });

  test('reads simple keys and removes the block', () => {
    const { meta, body } = splitFrontMatter('---\ndate: 2024-05-01 12:34\ntimezone: Europe/Vienna\n---\n# T\n');
    assert.deepEqual(meta, { date: '2024-05-01 12:34', timezone: 'Europe/Vienna' });
    assert.equal(body, '# T\n');
  });

  test('quotes, comments, key case, lists', () => {
    const { meta } = splitFrontMatter(
      '---\nDate: "2024-05-01"\nTZ: \'UTC\'\ntitle: Note   # comment\ntags:\n  - a\n  - b\n---\n');
    assert.deepEqual(meta, { date: '2024-05-01', tz: 'UTC', title: 'Note', tags: '' });
  });

  test('BOM, CRLF and "..." as terminator', () => {
    const { meta, body } = splitFrontMatter('﻿---\r\ndate: 2024-05-01\r\n...\r\n# T\r\n');
    assert.deepEqual(meta, { date: '2024-05-01' });
    assert.equal(body, '# T\r\n');
  });

  test('empty block', () => {
    assert.deepEqual(splitFrontMatter('---\n---\nText'), { meta: {}, body: 'Text' });
  });

  test('--- in the middle of the text is not front matter', () => {
    const text = '# T\n\n---\ndate: 2024-05-01\n---\n';
    assert.deepEqual(splitFrontMatter(text), { meta: {}, body: text });
  });
});

describe('parseDate', () => {
  const utc = (...a) => Date.UTC(...a);
  test('accepted formats', () => {
    assert.deepEqual(parseDate('2024-05-01'), { wallMs: utc(2024, 4, 1), offset: null });
    assert.deepEqual(parseDate('2024-05-01 12:34'), { wallMs: utc(2024, 4, 1, 12, 34), offset: null });
    assert.deepEqual(parseDate('2024-05-01T12:34:56'), { wallMs: utc(2024, 4, 1, 12, 34, 56), offset: null });
    assert.deepEqual(parseDate('2024:05:01 12:34:56'), { wallMs: utc(2024, 4, 1, 12, 34, 56), offset: null });
    assert.deepEqual(parseDate('2024-05-01T12:34:56.789Z'), { wallMs: utc(2024, 4, 1, 12, 34, 56), offset: 0 });
    assert.deepEqual(parseDate('2024-05-01T12:34:56+05:30'), { wallMs: utc(2024, 4, 1, 12, 34, 56), offset: 330 });
    assert.deepEqual(parseDate('2024-05-01T12:34:56-0700'), { wallMs: utc(2024, 4, 1, 12, 34, 56), offset: -420 });
  });

  for (const bad of ['2024-13-01', '2024-02-30', '2024-05-01 24:00', '2024-05-01 12:60', '01.05.2024', 'yesterday']) {
    test(`invalid: ${bad}`, () => assert.throws(() => parseDate(bad), /invalid date/));
  }
});

describe('parseZone', () => {
  const summer = Date.UTC(2024, 6, 1);
  const winter = Date.UTC(2024, 0, 15);
  test('fixed offsets and UTC', () => {
    assert.equal(parseZone('+02:00')(summer), 120);
    assert.equal(parseZone('-0330')(summer), -210);
    assert.equal(parseZone('UTC+1')(summer), 60);
    assert.equal(parseZone('UTC')(summer), 0);
    assert.equal(parseZone('Z')(summer), 0);
  });
  test('IANA zones with daylight saving time', () => {
    assert.equal(parseZone('Europe/Vienna')(summer), 120);
    assert.equal(parseZone('Europe/Vienna')(winter), 60);
    assert.equal(parseZone('America/New_York')(summer), -240);
    assert.equal(parseZone('Asia/Kolkata')(winter), 330);
  });
  test('empty = machine time, unknown = error', () => {
    assert.equal(parseZone(undefined), null);
    assert.throws(() => parseZone('Mars/Olympus'), /unknown time zone/);
  });
});

describe('exifTime', () => {
  const mtime = new Date(Date.UTC(2023, 6, 4, 8, 20, 30)); // 10:20:30 in Vienna (summer)
  const cases = [
    ['no front matter: mtime in machine time', {}, '2023:07:04 10:20:30', '+02:00'],
    ['no date, timezone set: mtime converted', { timezone: '+09:00' }, '2023:07:04 17:20:30', '+09:00'],
    ['date without offset: machine time, winter', { date: '2024-01-15 08:00' }, '2024:01:15 08:00:00', '+01:00'],
    ['date without offset + timezone', { date: '2024-05-01', timezone: 'America/New_York' }, '2024:05:01 00:00:00', '-04:00'],
    ['date with offset: as written', { date: '2024-05-01T12:34:56+05:30' }, '2024:05:01 12:34:56', '+05:30'],
    ['date with offset + timezone: converted', { date: '2024-05-01T12:34:56Z', timezone: 'Europe/Vienna' }, '2024:05:01 14:34:56', '+02:00'],
    ['tz as short form', { date: '2024-05-01 12:00', tz: 'UTC' }, '2024:05:01 12:00:00', '+00:00'],
    ['gap at the DST switch', { date: '2024-03-31 02:30', timezone: 'Europe/Vienna' }, '2024:03:31 03:30:00', '+02:00'],
  ];
  for (const [name, meta, stamp, offset] of cases) {
    test(name, () => assert.deepEqual(exifTime(meta, mtime), { stamp, offset }));
  }
  test('errors are passed on', () => {
    assert.throws(() => exifTime({ date: '2024-13-01' }, mtime), /invalid date/);
    assert.throws(() => exifTime({ timezone: 'Foo/Bar' }, mtime), /unknown time zone/);
  });
});

describe('writing and reading EXIF', () => {
  const time = { stamp: '2024:05:01 12:34:56', offset: '+02:00' };

  test('round trip through a minimal JPEG', () => {
    const jpeg = insertExif(MINIMAL_JPEG, buildExif(time));
    assert.deepEqual([...jpeg.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xe1]);
    assert.deepEqual(readExifDate(jpeg), time);
  });

  test('APP1 goes after a JFIF APP0', () => {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const jfif = Buffer.concat([MINIMAL_JPEG.subarray(0, 2), app0, MINIMAL_JPEG.subarray(2)]);
    const jpeg = insertExif(jfif, buildExif(time));
    assert.deepEqual([...jpeg.subarray(2, 4)], [0xff, 0xe0]);
    assert.deepEqual([...jpeg.subarray(20, 22)], [0xff, 0xe1]);
    assert.deepEqual(readExifDate(jpeg), time);
  });

  test('not a JPEG -> error when writing, null when reading', () => {
    assert.throws(() => insertExif(Buffer.from('PNG'), buildExif(time)), /not a JPEG/);
    assert.equal(readExifDate(Buffer.from('\x89PNG\r\n')), null);
    assert.equal(readExifDate(MINIMAL_JPEG), null);
  });

  test('big endian (cameras) and fallback to DateTime', () => {
    // MM TIFF: IFD0 with DateTime (0x0132) only, no Exif IFD
    const t = Buffer.alloc(46);
    t.write('MM\0*', 0, 'latin1');
    t.writeUInt32BE(8, 4);
    t.writeUInt16BE(1, 8);
    t.writeUInt16BE(0x0132, 10);
    t.writeUInt16BE(2, 12);
    t.writeUInt32BE(20, 14);
    t.writeUInt32BE(26, 18);
    t.write('2019:08:15 07:08:09\0', 26, 'latin1');
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]);
    const app1 = Buffer.from([0xff, 0xe1, 0, 0]);
    app1.writeUInt16BE(payload.length + 2, 2);
    const jpeg = Buffer.concat([MINIMAL_JPEG.subarray(0, 2), app1, payload, MINIMAL_JPEG.subarray(2)]);
    assert.deepEqual(readExifDate(jpeg), { stamp: '2019:08:15 07:08:09', offset: null });
  });

  test('broken EXIF -> null instead of a crash', () => {
    const jpeg = insertExif(MINIMAL_JPEG, buildExif(time));
    assert.equal(readExifDate(jpeg.subarray(0, 30)), null);
  });
});

describe('setFrontMatter', () => {
  const D = '2024-05-01T12:34:56';
  test('creates a block', () => {
    assert.deepEqual(setFrontMatter('# T\n', D, 'Europe/Vienna', false), {
      text: `---\ndate: ${D}\ntimezone: Europe/Vienna\n---\n# T\n`,
      changes: [`date: ${D}`, 'timezone: Europe/Vienna'],
    });
  });

  test('extends an existing block, keeps BOM, CRLF and other keys', () => {
    const { text } = setFrontMatter('﻿---\r\ntitle: X\r\n---\r\n# T\r\n', D, 'UTC', false);
    assert.equal(text, `﻿---\r\ndate: ${D}\r\ntimezone: UTC\r\ntitle: X\r\n---\r\n# T\r\n`);
  });

  test('existing date is kept, timezone is added', () => {
    const r = setFrontMatter('---\ndate: 2020-01-01\n---\n', D, 'UTC', false);
    assert.equal(r.text, '---\ndate: 2020-01-01\ntimezone: UTC\n---\n');
    assert.deepEqual(r.changes, ['timezone: UTC']);
  });

  test('--force replaces date, an existing tz stays', () => {
    const r = setFrontMatter('---\ndate: 2020-01-01\ntz: UTC\n---\n', D, 'Europe/Vienna', true);
    assert.equal(r.text, `---\ndate: ${D}\ntz: UTC\n---\n`);
    assert.deepEqual(r.changes, [`date: ${D} (replaced)`]);
  });

  test('nothing to do', () => {
    assert.deepEqual(setFrontMatter(`---\ndate: ${D}\ntimezone: UTC\n---\n`, D, 'UTC', true).changes, []);
  });

  test('timezone null -> no timezone', () => {
    assert.equal(setFrontMatter('# T\n', `${D}+05:30`, null, false).text, `---\ndate: ${D}+05:30\n---\n# T\n`);
  });
});

describe('pageFiles', () => {
  const dest = path.join('out', 'note.jpg');
  test('one page = no number, otherwise two digits, three from 100 pages', () => {
    assert.deepEqual(pageFiles(dest, 1), [dest]);
    assert.deepEqual(pageFiles(dest, 2).map((f) => path.basename(f)), ['note-01.jpg', 'note-02.jpg']);
    assert.equal(path.basename(pageFiles(dest, 100)[0]), 'note-001.jpg');
  });
});

describe('collectJobs', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'md2jpg-unit-'));
    for (const f of ['a.md', 'b.markdown', 'c.txt', 'sub/d.md', '.hidden/e.md', 'node_modules/f.md', '@eaDir/g.md']) {
      await mkdir(path.join(dir, path.dirname(f)), { recursive: true });
      await writeFile(path.join(dir, f), '# x\n');
    }
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('folders recursively, hidden and system folders skipped', async () => {
    const jobs = await collectJobs([dir], null, '.jpg');
    assert.deepEqual(jobs.map((j) => path.relative(dir, j.src)), ['a.md', 'b.markdown', path.join('sub', 'd.md')]);
    assert.equal(jobs[2].dest, path.join(dir, 'sub', 'd.jpg'));
  });

  test('--out keeps subfolders, a single file goes directly into it', async () => {
    const out = path.join(dir, 'out');
    const jobs = await collectJobs([dir, path.join(dir, 'sub', 'd.md')], out, '.png');
    assert.equal(jobs[2].dest, path.join(out, 'sub', 'd.png'));
    assert.equal(jobs[3].dest, path.join(out, 'd.png'));
  });

  test('missing path -> error', async () => {
    await assert.rejects(collectJobs([path.join(dir, 'missing.md')], null, '.jpg'), /not found/);
  });
});
