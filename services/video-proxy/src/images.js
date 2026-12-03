// MODE images: normalises every image in a Drive folder (FOLDER_ID, the Asset Manager's Images
// folder) and its subfolders to the sizes the graphics use, started from Bilder → Normalisera
// bilder (apps/video-assets/src/images.js, which picks the same images to show what will happen):
//
//   landscape (wider than tall)  → exactly 1920 × 1080
//   portrait (taller than wide)  → exactly 720 × 1080
//
// The image is scaled to that size whatever its shape: one that is not 16:9 (or 2:3) is stretched.
// Square images, images already that size, rotated photos (their orientation is in EXIF, which the
// new file would lose), and formats other than PNG and JPEG are left alone.
//
// Each image is replaced in place: the same file (ID, name, folder, format) gets the new content,
// and its earlier versions are deleted, so the original cannot be restored from Drive.
//
// Progress goes to OBJECT.json in BUCKET (read by the Asset Manager's watcher, which mails the person
// who started it): { state: 'working' | 'done' | 'error', run, total, done, changed, failed: [{ name,
// message }], message, updated }.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SIZES = { landscape: { width: 1920, height: 1080 }, portrait: { width: 720, height: 1080 } };
const FORMATS = {
  'image/png': { ext: '.png', args: [] },
  'image/jpeg': { ext: '.jpg', args: ['-q:v', '2'] }, // ffmpeg's best JPEG quality but one
};

/**
 * What to do with an image as Drive describes it ({ mimeType, imageMediaMetadata }): { width,
 * height } to scale it to, or { skip } with the reason. (The same rule as normaliseTarget_ in
 * apps/video-assets/src/images.js.)
 */
function normaliseTarget(file) {
  const meta = file.imageMediaMetadata || {};
  const w = Number(meta.width) || 0;
  const h = Number(meta.height) || 0;
  if (!FORMATS[file.mimeType]) return { skip: 'format' };
  if (!w || !h) return { skip: 'unknown size' };
  if (Number(meta.rotation) || 0) return { skip: 'rotated' };
  if (w === h) return { skip: 'square' };
  const size = SIZES[w > h ? 'landscape' : 'portrait'];
  if (w === size.width && h === size.height) return { skip: 'done' };
  return size;
}

/** ffmpeg's arguments scaling the image input to width × height (stretched) as output. */
function normaliseArgs(input, output, { width, height }, mimeType) {
  return ['-hide_banner', '-nostdin', '-y', '-i', input, '-vf', `scale=${width}:${height}:flags=lanczos,setsar=1`,
    '-frames:v', '1', ...FORMATS[mimeType].args, '-update', '1', output];
}

/** Every image in the folder and its subfolders, with path (below the folder) for the log. */
async function listImages(api, folderId) {
  const out = [];
  let level = [{ id: folderId, prefix: '' }];
  const seen = new Set([folderId]);
  while (level.length) {
    const next = [];
    for (const folder of level) {
      for (const f of await api.listChildren(folder.id)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        const p = folder.prefix + f.name;
        if (f.mimeType === 'application/vnd.google-apps.folder') next.push({ id: f.id, prefix: p + '/' });
        else if (/^image\//.test(f.mimeType || '')) out.push(Object.assign({ path: p }, f));
      }
    }
    level = next;
  }
  return out;
}

/** Runs the job: normalises the folder's images one at a time; one failing does not stop the rest. */
async function normaliseImages({ folderId, bucket, object, runId }, { api, run, now = () => new Date() }) {
  const status = { state: 'working', run: runId || '', total: 0, done: 0, changed: [], failed: [], message: '' };
  const write = async () => {
    try {
      await api.writeJson(bucket, object + '.json', Object.assign({}, status, { updated: now().toISOString() }));
    } catch (e) {
      console.error('Could not write the status: ' + e.message);
    }
  };
  await write();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'images-'));
  try {
    const todo = (await listImages(api, folderId)).map((f) => ({ file: f, size: normaliseTarget(f) })).filter((t) => !t.size.skip);
    status.total = todo.length;
    console.log(`${todo.length} images to normalise`);
    await write();
    let written = Date.now();
    for (const { file, size } of todo) {
      const input = path.join(dir, 'in' + FORMATS[file.mimeType].ext);
      const output = path.join(dir, 'out' + FORMATS[file.mimeType].ext);
      try {
        await api.download(file.id, input);
        await run('ffmpeg', normaliseArgs(input, output, size, file.mimeType));
        await api.replaceContent(file.id, output, file.mimeType);
        const kept = await api.deleteOldRevisions(file.id);
        if (kept) console.log(`${file.path}: ${kept} earlier version(s) could not be deleted`);
        status.changed.push(file.path);
        console.log(`${file.path}: ${file.imageMediaMetadata.width}×${file.imageMediaMetadata.height} → ${size.width}×${size.height}`);
      } catch (e) {
        status.failed.push({ name: file.path, message: e.message.slice(0, 300) });
        console.error(`${file.path}: ${e.message}`);
      } finally {
        fs.rmSync(input, { force: true });
        fs.rmSync(output, { force: true });
      }
      status.done++;
      if (Date.now() - written > 5000) { await write(); written = Date.now(); }
    }
    status.state = 'done';
  } catch (e) {
    status.state = 'error';
    status.message = e.message.slice(0, 500);
    throw e;
  } finally {
    await write();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return status;
}

module.exports = { SIZES, FORMATS, normaliseTarget, normaliseArgs, listImages, normaliseImages };
