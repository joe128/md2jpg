# md2jpg

Renders Markdown files as JPEG images in GitHub style: dark or light theme, syntax highlighting,
tables, task lists, local images and Mermaid diagrams. Long documents are split into pages
(`name-01.jpg`, `name-02.jpg`, …). Each JPEG gets the note's date as EXIF `DateTimeOriginal` –
from `date`/`timezone` in the front matter, otherwise from the file's modification time.

Based on the official Playwright image (Chromium and fonts included).

## Usage

The current folder is mounted as `/data`; all paths are relative to it.

```bash
docker run --rm --user "$(id -u):$(id -g)" -e TZ=Europe/Vienna -v "$PWD:/data" \
  <user>/md2jpg notes.md                 # -> notes.jpg next to notes.md

docker run --rm --user "$(id -u):$(id -g)" -e TZ=Europe/Vienna -v "$PWD:/data" \
  <user>/md2jpg docs/ -o out/ -t light   # whole folder, structure kept below out/
```

- `--user` makes the images belong to you instead of root.
- `TZ` sets the time zone for EXIF dates taken from file modification times (default UTC).
- Images outside the mounted folder cannot be loaded.

Copy EXIF dates of previously rendered images into the front matter (renders nothing):

```bash
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/data" <user>/md2jpg --migrate docs/ -n
```

All options: `docker run --rm <user>/md2jpg --help`

## Tags

| Tag | Meaning |
|-----|---------|
| `latest` | newest release |
| `1.2.3`, `1.2`, `1` | release versions (semver) |

Images are rebuilt automatically when the published image has fixable vulnerabilities in the base
system (nightly scan); such a rebuild is released as a new patch version.

Source, full documentation and changelog: see the GitHub repository.
