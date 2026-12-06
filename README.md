# md2jpg – Markdown to JPEG

Renders Markdown files as images in GitHub style: dark or light theme, syntax highlighting,
tables, task lists, local images and **Mermaid** diagrams.

## Status
### Latest Build
[![Pipeline](https://github.com/joe128/md2jpg/actions/workflows/pipeline.yml/badge.svg?branch=main)](https://github.com/joe128/md2jpg/actions/workflows/pipeline.yml)

### Latest Docker-Image
[![Docker Image Version (tag)](https://img.shields.io/docker/v/joeu128/md2jpg/latest)](https://hub.docker.com/r/joeu128/md2jpg)

## How it works

```mermaid
flowchart LR
    MD["file.md"] --> M["marked<br/>+ highlight.js"] --> H["HTML<br/>github-markdown-css"]
    H --> B["Chromium (Playwright)<br/>Mermaid rendered in page"] --> J["file.jpg"]
```

- Input: one or more files and/or folders (folders are searched recursively for `*.md` /
  `*.markdown`; hidden folders, `node_modules`, `@eaDir`, `#recycle` are skipped).
- Output: next to the source by default, or into `--out`. For folder inputs the subfolder
  structure is kept below `--out`.
- YAML front matter is not rendered; `date` and `timezone` from it set the EXIF date (see below).
  Relative image paths are resolved from the Markdown file's folder.
- The image has a fixed width (`--width`). Short documents get one image with the height of the
  content; long ones are split into pages (see below).
- JPEGs get an EXIF `DateTimeOriginal` (also `DateTimeDigitized`, `DateTime` and the
  `OffsetTime*` tags), so photo tools sort them by the date of the note. PNGs (`--png`) get no EXIF.

## Date and time zone (front matter)

By default the EXIF date is the Markdown file's modification time in the local time of the machine
running md2jpg (in Docker set `TZ`, e.g. `-e TZ=Europe/Vienna`, otherwise UTC is used).
A front matter block at the very top of the file overrides this:

```markdown
---
date: 2024-05-01 12:34:56
timezone: Europe/Vienna
---
# My note
```

| Key | Values |
|-----|--------|
| `date` | `2024-05-01`, `2024-05-01 12:34`, `2024-05-01 12:34:56`, `2024-05-01T12:34:56+02:00`, `…Z`, also EXIF style `2024:05:01 12:34:56`; quotes are allowed |
| `timezone` (or `tz`) | IANA name (`Europe/Vienna`, `America/New_York`), `UTC`, or a fixed offset (`+02:00`) |

How they combine:

```mermaid
flowchart TD
    D{"date in<br/>front matter?"} -- no --> M["file modification time,<br/>shown in timezone<br/>(or machine time)"]
    D -- yes --> O{"date has an offset<br/>(+02:00 / Z)?"}
    O -- no --> W["time as written,<br/>offset from timezone<br/>(or machine time zone)"]
    O -- yes --> T{"timezone set?"}
    T -- no --> A["time and offset<br/>as written"]
    T -- yes --> C["same instant,<br/>converted to timezone"]
```

Summer time is handled per date (`2024-01-15` in `Europe/Vienna` → `+01:00`, `2024-05-01` →
`+02:00`). Keys are case-insensitive; other keys (`title`, `tags`, …) are ignored. An invalid
date or unknown time zone is reported as an error for that file.

## Migration: take the date from existing JPEGs

Images rendered before front matter support carry the note's old modification time in EXIF. Once
the Markdown file is edited, that date would be lost on the next render. `--migrate` copies it
into the front matter first – nothing is rendered, no browser is needed:

```bash
node md2jpg.mjs --migrate docs/ -n                 # dry run: show what would change
node md2jpg.mjs --migrate docs/                    # JPEGs next to the .md files
node md2jpg.mjs --migrate docs/ -o out/            # JPEGs in out/<subfolders>/ (same layout as rendering)
node md2jpg.mjs --migrate note.md --timezone UTC   # other time zone than Europe/Vienna
```

```mermaid
flowchart LR
    MD["note.md"] --> J{"note.jpg or<br/>note-01.jpg?"}
    J -- no --> S["skipped"]
    J -- yes --> E["EXIF DateTimeOriginal<br/>+ OffsetTimeOriginal"]
    E --> F["front matter:<br/>date + timezone"]
```

| Option | Meaning |
|--------|---------|
| `--timezone <tz>` | time zone written if the file has none (default `Europe/Vienna`) |
| `--force` | replace an existing `date` (default: keep it) |
| `-n`, `--dry-run` | only print what would change |

Rules:

- The JPEG is looked up where rendering would write it: `<name>.jpg`, or `<name>-01.jpg` for paged
  output; with `-o` below that folder.
- The date is read from `DateTimeOriginal` (fallback `DateTime`); any EXIF works, not only md2jpg's.
- Written as `date: 2024-05-01T12:34:56` plus `timezone: Europe/Vienna` if neither `timezone`
  nor `tz` exists. An existing `date` is kept unless `--force` is given.
- If the JPEG has an offset that does not match the time zone at that date (e.g. `+05:30`), the
  date is written with that offset (`2024-05-01T12:34:56+05:30`) and no time zone is added, so the
  next render produces exactly the same EXIF date.
- The front matter is created if missing; other keys, line endings (LF/CRLF) and a BOM are kept.
- The modification time of the Markdown file is preserved.
- Files without a matching JPEG, or whose JPEG has no EXIF date, are skipped and counted.

## Usage

```text
md2jpg <file.md|folder> [...] [options]

  -o, --out <folder>   target folder (default: next to the source file)
  -t, --theme <name>   dark | light (default: dark)
  -w, --width <px>     page width in CSS pixels (default: 900)
  -s, --scale <n>      pixel density, 2 = sharp on HiDPI (default: 2)
  -q, --quality <n>    JPEG quality 1–100 (default: 90)
      --css <file>     additional stylesheet (overrides the theme)
      --browser <b>    auto | chromium | msedge | chrome (default: auto)
  -p, --page-height <px>
                       page height in CSS pixels (default: A4 ratio of the width,
                       i.e. 1273 for 900; 0 = never split)
      --png            write PNG instead of JPEG (no EXIF)

md2jpg --migrate <file.md|folder> [...] [-o <folder>] [--timezone <tz>] [--force] [-n]
                       copy the EXIF date of existing JPEGs into the front matter (see below)
```

## Pages

If the content is taller than one page, md2jpg writes `<name>-01.jpg`, `<name>-02.jpg`, … instead
of `<name>.jpg`. All pages have the same size (`--width` × `--page-height`, × `--scale` in
pixels); the last one is filled with the background.

Where a page ends:

1. at a manual break – a line `<!-- pagebreak -->` or `\newpage` in the Markdown,
2. otherwise between blocks (paragraphs, headings, lists, tables, code blocks); a heading is moved
   to the next page together with the block that follows it,
3. a block that does not fit (long paragraph, table, list or code block) is split between text
   lines, table rows, list items or code lines – a heading stays with the first lines below it,
4. images and Mermaid diagrams taller than a page are scaled down to fit; only if nothing else
   works the content is cut at the page height.

Page images left over from an earlier run (e.g. `notes-05.jpg` after the note got shorter, or
`notes.jpg` when it now has pages) are deleted, so the target folder always matches the source.
Do not keep own files named `<name>-NN.jpg` next to the output.

Examples:

```bash
node md2jpg.mjs notes.md                          # -> notes.jpg next to notes.md
node md2jpg.mjs notes.md other.md -o ~/images     # -> ~/images/notes.jpg, ~/images/other.jpg
node md2jpg.mjs docs/ -o out/ --theme light       # -> out/<subfolders>/<name>.jpg
node md2jpg.mjs card.md -w 600 --css card.css     # narrow card with own styling
node md2jpg.mjs long.md -p 0                      # one tall image, no pages
```

Existing images are overwritten. Exit code is `1` if a file failed; Mermaid syntax errors only
produce a warning (the image shows Mermaid's error box).

## Installation (Windows / Linux / macOS)

Requires Node.js ≥ 20.

```bash
npm ci
```

`--browser auto` tries Playwright's own Chromium first, then the installed Edge, then Chrome – on
Windows Edge is always there, so nothing else is needed. To use Playwright's Chromium instead:

```bash
npm run browser
```

## Docker (e.g. on the NAS)

The image is based on `mcr.microsoft.com/playwright`, which already contains Chromium and fonts.
Releases are published on Docker Hub as `<user>/md2jpg` (`latest`, `x.y.z`, `x.y`, `x`; see
`docker/README.md`, which is also the Docker Hub description):

```bash
docker run --rm --user "$(id -u):$(id -g)" -e TZ=Europe/Vienna -v "$PWD:/data" <user>/md2jpg docs/ -o out/
```

Or build it yourself (the build context is the repository root):

```bash
docker build -f docker/Dockerfile -t md2jpg .
```

Paths are relative to the mounted folder (`/data`). Images outside the mounted folder cannot be
loaded. The base image tag must match the `playwright` version in `package.json` – Renovate updates
both in one PR and CI checks that they match. `md2jpg --version` shows the release version.

## Development

### Tests

```bash
npm test          # all tests (unit + end-to-end, needs a browser like md2jpg itself)
npm run test:unit # pure functions only, no browser, < 1 s
```

The tests use Node's built-in test runner (`node:test`), no extra dependencies. Node ≥ 22 is needed
to run them (glob support in `node --test`); md2jpg itself runs on Node ≥ 20.

| File | Covers |
|------|--------|
| `test/unit.test.mjs` | front matter parsing, date formats, time zones and DST, EXIF write/read round trip (incl. big-endian camera EXIF), migration front-matter editing, page file names, folder scanning |
| `test/cli.test.mjs` | runs `md2jpg.mjs` as a program: EXIF from front matter and from the file date, Mermaid, page splitting (heading stays with the lines below – checked by decoding the PNG pages), manual breaks, cleanup of stale pages, `-o` with subfolders, error handling, `--migrate` incl. dry run and round trip |

### CI, releases and dependency updates

`.github/workflows/ci.yml` tests every change and releases from `main`:

```mermaid
flowchart TD
    PR["pull request<br/>(e.g. Renovate)"] --> T["run-tests<br/>version check, Chromium, npm test"]
    PR --> D["docker-build-test<br/>build + smoke test as non-root"]
    T & D --> M{"green?"}
    M -- "minor / patch" --> AM["automerge"]
    M -- major --> MAN["manual review"]

    P["push to main"] --> T2["run-tests"] --> R["release-and-changelog<br/>CHANGELOG.md, package.json,<br/>tag, GitHub release"]
    W["manual run<br/>patch / minor / major"] --> T2
    S["nightly 03:00 /<br/>manual security_scan"] --> SC["security-scan<br/>Trivy on :latest"]
    SC -- "fixable HIGH/CRITICAL" --> R
    R --> B["build-and-push<br/>Docker Hub: latest, x.y.z, x.y, x"] --> H["update-docker-hub-readme"]
```

| Trigger | What happens |
|---------|--------------|
| pull request | `run-tests` (Playwright version in Dockerfile = npm, Chromium, `npm test`) and `docker-build-test` (build the image, render a folder with `--user` and `TZ` as on the NAS, check files and EXIF date). Nothing is published. |
| push to `main` | `run-tests`; if there are `feat`/`fix` commits since the last tag (Conventional Commits), a release: `CHANGELOG.md`, version in `package.json`/`package-lock.json`, tag `x.y.z`, GitHub release, Docker image. Pushes with only `chore`/`docs` commits release nothing. |
| manual run | release with the chosen bump (`patch`/`minor`/`major`), also without new commits |
| nightly / manual `security_scan` | Trivy scans `<user>/md2jpg:latest` for fixable HIGH/CRITICAL vulnerabilities (listed in the job summary). Only if any are found: patch release and a rebuild without cache (fresh base image, `apt-get upgrade`). |
| change of `docker/README.md` | the Docker Hub description is updated (also after every image push) |

Changes to `README.md` alone do not start the workflow.

Repository secrets:

| Secret | Purpose |
|--------|---------|
| `PAT` | fine-grained token with *Contents: read and write* – pushes the release commit and tag to `main` (also if `main` is protected) and creates the release |
| `DOCKER_USERNAME` | Docker Hub user; the image is `<DOCKER_USERNAME>/<repository name>` |
| `DOCKER_SECRET` | Docker Hub access token with *Read & Write* (for the description: *Read, Write, Delete*) |

Commit messages must follow [Conventional Commits](https://www.conventionalcommits.org/)
(`feat: …` → minor, `fix: …` → patch, `feat!: …` → major) for releases to happen. With squash
merges the PR title becomes the commit message.

`renovate.json` follows the same rules as authentik-impersonate: versions pinned, actions pinned to
digests, minor/patch automerged after a green run, majors manual. Its commits are semantic
(`fix(deps): …` for runtime dependencies → patch release with a new image, `chore(deps): …` for
actions and lock file maintenance → no release). `playwright` (npm) and the
`mcr.microsoft.com/playwright` base image are grouped into one PR, so both move together. The
Node version for CI is in `.node-version` (even majors only).

## Styling

The default look is GitHub's (`github-markdown-css` + highlight.js `github`/`github-dark`).
Additional CSS via `--css` is applied last, for example:

```css
/* card.css */
html, body, #page { background: #111827; }           /* Tailwind gray-900 */
#page { padding: 32px; }
.markdown-body { color: #e5e7eb; font-size: 18px; }
.markdown-body a { color: #2dd4bf; }                  /* teal-400 */
```

Page structure: `#page` (width and padding) → `#viewport` (page section) → `article.markdown-body`
(content). The page height is computed from the padding of `#page`, so own padding works with pages. Mermaid diagrams
are `pre.mermaid` and use Mermaid's `dark` or `default` theme.
