// Tests for normalising images (images.js): which images are picked, and a run over a fake Drive
// with the real ffmpeg (skipped without it).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { normaliseTarget, normaliseArgs, normaliseImages } = require('../src/images');
const { runCommand } = require('../src/proxy');

const has = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { return null; } };
const FFMPEG = has('ffmpeg', ['-hide_banner', '-version']);
const img = (w, h, o = {}) => Object.assign({ mimeType: 'image/png', imageMediaMetadata: { width: w, height: h } }, o);

test('landscape goes to 1920 × 1080 and portrait to 720 × 1080, stretched; the rest is left alone', () => {
  assert.deepEqual(normaliseTarget(img(3840, 2160)), { width: 1920, height: 1080 });
  assert.deepEqual(normaliseTarget(img(1000, 800)), { width: 1920, height: 1080 });
  assert.deepEqual(normaliseTarget(img(1080, 1920)), { width: 720, height: 1080 });
  assert.deepEqual(normaliseTarget(img(800, 1000, { mimeType: 'image/jpeg' })), { width: 720, height: 1080 });
  assert.equal(normaliseTarget(img(1920, 1080)).skip, 'done');
  assert.equal(normaliseTarget(img(720, 1080)).skip, 'done');
  assert.equal(normaliseTarget(img(500, 500)).skip, 'square');
  assert.equal(normaliseTarget(img(4000, 3000, { imageMediaMetadata: { width: 4000, height: 3000, rotation: 1 } })).skip, 'rotated');
  assert.equal(normaliseTarget(img(0, 0, { mimeType: 'image/svg+xml' })).skip, 'format');
  assert.equal(normaliseTarget(img(800, 600, { mimeType: 'image/gif' })).skip, 'format');
  assert.equal(normaliseTarget({ mimeType: 'image/png' }).skip, 'unknown size');
});

test('the ffmpeg command scales to the exact size, square pixels, one frame', () => {
  const args = normaliseArgs('in.jpg', 'out.jpg', { width: 720, height: 1080 }, 'image/jpeg');
  assert.equal(args[args.indexOf('-vf') + 1], 'scale=720:1080:flags=lanczos,setsar=1');
  assert.equal(args[args.indexOf('-q:v') + 1], '2');
  assert.equal(args.at(-1), 'out.jpg');
});

test('a run replaces each image to fix in place, deletes its old versions, and reports failures', { skip: !FFMPEG && 'no ffmpeg' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'images-test-'));
  const make = (name, size) => {
    const p = path.join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}`, '-frames:v', '1', '-update', '1', p]);
    return fs.readFileSync(p);
  };
  const content = { a: make('a.png', '1000x800'), b: make('b.jpg', '600x900'), ok: make('ok.png', '1920x1080'), bad: Buffer.from('not an image') };
  const tree = {
    root: [{ id: 'sub', name: 'Genre', mimeType: 'application/vnd.google-apps.folder' },
      { id: 'a', name: 'a.png', ...img(1000, 800) }, { id: 'ok', name: 'ok.png', ...img(1920, 1080) },
      { id: 'bad', name: 'bad.png', ...img(400, 300) }],
    sub: [{ id: 'b', name: 'b.jpg', ...img(600, 900, { mimeType: 'image/jpeg' }) }],
  };
  const replaced = {};
  const pruned = [];
  const statuses = [];
  const api = {
    listChildren: async (id) => tree[id] || [],
    download: async (id, p) => fs.writeFileSync(p, content[id]),
    replaceContent: async (id, p, type) => { replaced[id] = { data: fs.readFileSync(p), type }; },
    deleteOldRevisions: async (id) => { pruned.push(id); return 0; },
    writeJson: async (bucket, object, value) => statuses.push({ object, value }),
  };
  const status = await normaliseImages({ folderId: 'root', bucket: 'b', object: 'images/normalise', runId: 'r1' }, { api, run: runCommand });
  assert.deepEqual(Object.keys(replaced).sort(), ['a', 'b']);
  assert.deepEqual(pruned.sort(), ['a', 'b']);
  const sizeOf = (id) => {
    const p = path.join(dir, 'check-' + id);
    fs.writeFileSync(p, replaced[id].data);
    return has('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'csv=p=0', p]).trim();
  };
  assert.equal(sizeOf('a'), 'png,1920,1080');
  assert.equal(sizeOf('b'), 'mjpeg,720,1080');
  assert.equal(replaced.b.type, 'image/jpeg');
  assert.equal(status.state, 'done');
  assert.equal(status.total, 3);
  assert.deepEqual(status.changed.sort(), ['Genre/b.jpg', 'a.png']);
  assert.equal(status.failed.length, 1);
  assert.equal(status.failed[0].name, 'bad.png');
  const last = statuses.at(-1);
  assert.equal(last.object, 'images/normalise.json');
  assert.equal(last.value.state, 'done');
  assert.equal(last.value.run, 'r1');
  fs.rmSync(dir, { recursive: true, force: true });
});
