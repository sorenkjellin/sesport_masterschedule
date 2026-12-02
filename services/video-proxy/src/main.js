// The Cloud Run job's entry point. The Asset Manager's player (apps/video-assets/src/player.js)
// starts it with MODE:
//
// proxy (default): makes the proxy of FILE_ID (proxy.js) and writes, in BUCKET:
//   OBJECT.mp4    the proxy
//   OBJECT.json   its status, which the Asset Manager reads while the window waits:
//                 { state: 'working', percent, updated }     while it is being made (every 10 s)
//                 { state: 'done', fps, frames, start, …, updated }   once OBJECT.mp4 is there
//                 { state: 'error', message, updated }        when it failed
//
// trim: cuts FILE_ID to the frames IN_FRAME to OUT_FRAME (trim.js) and uploads the result as a new
//   version of the same Drive file. Drive keeps the version before for 30 days, and its revision
//   is stored on the file (sesport.trimmedFrom), so the trim can be undone. Then it makes the new
//   version's proxy from the trimmed file. EXPECTED_MD5: the content the person trimmed; a file
//   changed since is not touched.
//   With TARGET (JSON, convert.js) the clip is also converted, in the same pass: another codec,
//   container, size or audio layout, as picked from a profile by the Asset Manager. A new container
//   renames the file (clip.mxf -> clip.mov; nothing writes MXF), and an MXF is trimmed into a .mov.
// undo: puts the version before the last trim (or conversion) back as the newest version, with its
//   name.
// Both write their status to OBJECT.json as above, with action 'trim' or 'undo', step, and when
// done the new content's md5.
//
// The bucket's lifecycle rule deletes everything in it after 30 days.
//
// When SPREADSHEET_ID is set, the clip's "Ready to trim" cell in Video Inbox follows along (as the
// probe job writes Probe status): "Working on it..." while its proxy is being made (or the clip
// trimmed), "Yes" once the proxy is there, "Error: …" when making it failed. A clip with no row
// there (gone from the inbox) is skipped.
//
// Settings (environment variables): BUCKET and SPREADSHEET_ID (set when deploying), SHEET_NAME
// (default Video Inbox), MODE, FILE_ID, OBJECT,
// REQUESTED_BY, and for trim IN_FRAME, OUT_FRAME, EXPECTED_MD5 and TARGET (optional), for undo EXPECTED_MD5, and
// RUN_ID, written in the status so the window knows it is this run's (set per run), FONT_FILE (set
// in the Dockerfile).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeProxy, runCommand, countArgs } = require('./proxy');
const { describeForTrim, formatOf, trimArgs, INTRA } = require('./trim');
const { CONTAINERS, unsupported, convertArgs, convertedName } = require('./convert');
const { googleApi, driveRelay } = require('./google');

const PROGRESS_EVERY_MS = 10000;
// The properties a trim stores on the file, so it can be undone.
const TRIM_KEYS = ['sesport.trimmedFrom', 'sesport.trimmedFromMd5', 'sesport.trimmedFromDuration', 'sesport.trimmedAt',
  'sesport.trimmedBy', 'sesport.trim', 'sesport.trimmedFromName', 'sesport.converted'];
const CONTENT_TYPES = { mov: 'video/quicktime', mp4: 'video/mp4' };
// The Video Inbox column, and what it says (the Asset Manager writes "Waiting to start job..." when
// it starts the job: apps/video-assets/src/player.js).
const READY_HEADER = 'Ready to trim';
const READY = { working: 'Working on it...', yes: 'Yes' };

/**
 * A ready(fileId, text) function writing the clip's Ready to trim cell; a failure is only logged
 * (the cell is a courtesy). No sheet: does nothing.
 */
function readyWriter(api, sheet) {
  if (!sheet) return async () => {};
  const write = api.sheetRow(sheet);
  return async (fileId, text) => {
    try {
      if (!(await write(fileId, { [READY_HEADER]: text }))) console.log(`${fileId} is not in ${sheet.sheetName}: ${READY_HEADER} not written`);
    } catch (e) {
      console.warn(`${READY_HEADER} not written for ${fileId}: ${e.message}`);
    }
  };
}

/** A status writer for bucket/object: write(value) adds the time, and the run's ID when given. */
function statusWriter(api, bucket, object, now, runId) {
  return (value) => api.writeJson(bucket, object, Object.assign({}, value, runId ? { run: runId } : {}, { updated: now().toISOString() }));
}

/** Calls write(percent) at most every PROGRESS_EVERY_MS; a failed write is only logged. Returns { report, flush }. */
function throttled(write) {
  let last = 0;
  let pending = Promise.resolve();
  return {
    report(fraction) {
      if (Date.now() - last < PROGRESS_EVERY_MS) return;
      last = Date.now();
      const percent = Math.min(99, Math.floor(fraction * 100));
      pending = pending.then(() => write(percent)).catch((e) => console.warn('Progress not written: ' + e.message));
    },
    flush: () => pending,
  };
}

/**
 * Makes the proxy of fileId and writes it and its status to bucket/object.
 * deps: api (googleApi()), relay (driveRelay), make (makeProxy), now, tmpDir, fontFile, source.
 */
async function run({ fileId, bucket, object }, { api, relay = driveRelay, make = makeProxy, now = () => new Date(),
  tmpDir = os.tmpdir(), fontFile = '', source, ready = async () => {} } = {}) {
  const status = statusWriter(api, bucket, object + '.json', now);
  const output = path.join(tmpDir, `proxy-${process.pid}-${Date.now()}.mp4`);
  let relayed;
  try {
    await status({ state: 'working', percent: 0 });
    await ready(fileId, READY.working);
    relayed = await relay({ fileId, source, token: api.token });
    const progress = throttled((percent) => status({ state: 'working', percent }));
    const info = await make({ input: relayed.url, output, fontFile, onProgress: progress.report });
    await progress.flush();
    await api.uploadFile(bucket, object + '.mp4', output, 'video/mp4');
    await status(Object.assign({ state: 'done' }, info));
    await ready(fileId, READY.yes);
    console.log(`Made gs://${bucket}/${object}.mp4: ${info.frames} frames at ${info.fps}, ${info.width}x${info.height}`);
    return info;
  } catch (e) {
    console.error(`Failed to make the proxy of ${fileId}: ${e.message}`);
    await ready(fileId, 'Error: ' + e.message.slice(0, 300));
    try {
      await status({ state: 'error', message: e.message.slice(0, 500) });
    } catch (e2) {
      console.error('Could not write the error: ' + e2.message);
    }
    throw e;
  } finally {
    if (relayed) await relayed.close();
    fs.rmSync(output, { force: true });
  }
}

/** Where a version's proxy goes: by the file's ID and the first 12 characters of the content's MD5. */
function proxyObject(fileId, md5) {
  return `proxies/${fileId}-${String(md5).slice(0, 12)}`;
}

/** A Swedish error for the Asset Manager's window, kept as the status's message. */
class Refusal extends Error {}

/**
 * Trims fileId to the frames inFrame..outFrame (and converts it to target, if given) and uploads it
 * as a new version, then makes its proxy. deps as for run, plus exec (runs ffmpeg and ffprobe; tests
 * replace it).
 */
async function trim({ fileId, bucket, object, inFrame, outFrame, expectedMd5, requestedBy, runId, target }, { api, relay = driveRelay,
  make = makeProxy, exec = runCommand, now = () => new Date(), tmpDir = os.tmpdir(), fontFile = '', source,
  ready = async () => {} } = {}) {
  const status = statusWriter(api, bucket, object + '.json', now, runId);
  const action = target ? 'convert' : 'trim';
  let relayed;
  let output;
  try {
    await status({ state: 'working', action, step: 'trim', percent: 0 });
    const fields = 'id,name,mimeType,md5Checksum,headRevisionId,size,properties';
    const file = await api.getFile(fileId, fields);
    if (file.md5Checksum !== expectedMd5) {
      throw new Refusal('Klippet har ändrats sedan fönstret öppnades. Stäng och öppna det igen.');
    }
    const { format, ext } = target ? { format: target.container, ext: CONTAINERS[target.container].ext } : formatOf(file.name);
    const name = target ? convertedName(file.name, target.container) : file.name.replace(/\.mxf$/i, ext);
    await ready(fileId, READY.working);
    output = path.join(tmpDir, `trim-${process.pid}-${Date.now()}${ext}`);
    relayed = await relay({ fileId, source, token: api.token });
    const original = describeForTrim(JSON.parse(await exec('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams',
      '-show_format', relayed.url])));
    const why = target ? unsupported(original, target) : '';
    if (why) throw new Refusal(why);
    const count = outFrame - inFrame + 1;
    const seconds = count / original.rate.fps;
    console.log(target
      ? `Converting "${file.name}" (${original.codec}) to ${target.label} as "${name}", frames ${inFrame}–${outFrame} (${count} frames), ` +
        `requested by ${requestedBy || 'unknown'}`
      : `Trimming "${file.name}" (${original.codec}${INTRA.includes(original.codec) ? ', copied' : ', re-encoded'}) ` +
        `to frames ${inFrame}–${outFrame} (${count} frames)${name !== file.name ? ` as "${name}"` : ''}, requested by ${requestedBy || 'unknown'}`);
    const progress = throttled((percent) => status({ state: 'working', action, step: 'trim', percent }));
    const read = (chunk) => {
      const m = /out_time_(?:us|ms)=(\d+)/g;
      let hit;
      while ((hit = m.exec(chunk))) progress.report(Number(hit[1]) / 1e6 / seconds);
    };
    await exec('ffmpeg', target ? convertArgs(relayed.url, output, original, { inFrame, outFrame, target })
      : trimArgs(relayed.url, output, original, { inFrame, outFrame, format }), { onStdout: read });
    await progress.flush();
    const made = JSON.parse(await exec('ffprobe', countArgs(output))).streams[0] || {};
    if (Number(made.nb_read_packets) !== count) {
      throw new Error(`the ${target ? 'converted' : 'trimmed'} clip has ${made.nb_read_packets} frames, not ${count}; nothing was changed`);
    }
    // Once more, just before it is replaced: nobody may have changed it meanwhile.
    const before = await api.getFile(fileId, fields);
    if (before.md5Checksum !== expectedMd5) throw new Refusal('Klippet ändrades medan det trimmades. Ingenting har ändrats.');
    await status({ state: 'working', action, step: 'upload', percent: 0 });
    const props = before.properties || {};
    const blob = await fs.openAsBlob(output);
    const renamed = name !== before.name;
    const updated = await api.uploadNewVersion(fileId, {
      body: blob, size: blob.size, contentType: CONTENT_TYPES[format],
      // A new container: the new name, and the type Drive plays it as.
      metadata: renamed || before.mimeType !== CONTENT_TYPES[format] ? { name, mimeType: CONTENT_TYPES[format] } : undefined,
      properties: {
        'sesport.trimmedFrom': before.headRevisionId,
        'sesport.trimmedFromMd5': before.md5Checksum,
        'sesport.trimmedFromDuration': props['sesport.duration'] || null,
        'sesport.trimmedAt': now().toISOString(),
        'sesport.trimmedBy': String(requestedBy || '').slice(0, 100) || null,
        'sesport.trim': `${inFrame}-${outFrame}`,
        // Undo puts the name back; the label says what it was converted to.
        'sesport.trimmedFromName': renamed ? before.name : null,
        'sesport.converted': target ? String(target.label || '').slice(0, 60) : null,
        // The new length at once; the probe the Asset Manager starts afterwards writes the rest.
        'sesport.duration': String(Math.floor(seconds + 1e-6)),
      },
    });
    console.log(`Uploaded the ${target ? 'converted' : 'trimmed'} "${name}" as a new version (${updated.md5Checksum}); the old one is revision ${before.headRevisionId}`);
    // The new version's proxy, from the local file: the window can show it at once.
    await status({ state: 'working', action, step: 'proxy', percent: 0 });
    let proxied = false;
    try {
      const target = proxyObject(fileId, updated.md5Checksum);
      const proxyStatus = statusWriter(api, bucket, target + '.json', now);
      const proxyFile = output + '.proxy.mp4';
      try {
        const info = await make({ input: output, output: proxyFile, fontFile });
        await api.uploadFile(bucket, target + '.mp4', proxyFile, 'video/mp4');
        await proxyStatus(Object.assign({ state: 'done' }, info));
        proxied = true;
      } finally {
        fs.rmSync(proxyFile, { force: true });
      }
    } catch (e) {
      console.warn(`Saved, but the new proxy was not made (the window makes it when opened): ${e.message}`);
    }
    // Empty when there is no proxy yet: the next rebuild of Video Inbox starts one.
    await ready(fileId, proxied ? READY.yes : '');
    const done = { state: 'done', action, md5: updated.md5Checksum, frames: count, seconds: Math.floor(seconds + 1e-6) };
    if (renamed) done.name = name;
    await status(done);
    return done;
  } catch (e) {
    console.error(`Failed to ${action} ${fileId}: ${e.message}`);
    await failed(status, action, e);
    // The clip is as it was. Empty: the next rebuild finds its proxy ("Yes") or makes one.
    await ready(fileId, '');
    throw e;
  } finally {
    if (relayed) await relayed.close();
    if (output) fs.rmSync(output, { force: true });
  }
}

/** Puts the version before the last trim of fileId back as its newest version. deps: api, now. */
async function undo({ fileId, bucket, object, expectedMd5, requestedBy, runId }, { api, now = () => new Date(),
  ready = async () => {} } = {}) {
  const status = statusWriter(api, bucket, object + '.json', now, runId);
  try {
    await status({ state: 'working', action: 'undo', step: 'upload', percent: 0 });
    const file = await api.getFile(fileId, 'id,name,mimeType,md5Checksum,properties');
    const props = file.properties || {};
    const revision = props['sesport.trimmedFrom'];
    if (!revision) throw new Refusal('Klippet har ingen trimning att ångra.');
    if (file.md5Checksum !== expectedMd5) throw new Refusal('Klippet har ändrats sedan fönstret öppnades. Stäng och öppna det igen.');
    let res;
    try {
      res = await api.downloadRevision(fileId, revision);
    } catch (e) {
      if (e.status === 404) throw new Refusal('Originalet finns inte längre i Drive: äldre versioner sparas i 30 dagar.');
      throw e;
    }
    const size = Number(res.headers.get('content-length'));
    if (!(size > 0)) throw new Error('Drive did not say how large the original is');
    console.log(`Undoing the trim of "${file.name}": revision ${revision} back as the newest version, requested by ${requestedBy || 'unknown'}`);
    const cleared = {};
    TRIM_KEYS.forEach((k) => { cleared[k] = null; });
    cleared['sesport.duration'] = props['sesport.trimmedFromDuration'] || null;
    const contentType = res.headers.get('content-type') || file.mimeType;
    const oldName = props['sesport.trimmedFromName'];
    const updated = await api.uploadNewVersion(fileId, {
      body: res.body, size, contentType, properties: cleared,
      metadata: oldName ? { name: oldName, mimeType: contentType } : undefined,
    });
    const done = { state: 'done', action: 'undo', md5: updated.md5Checksum };
    if (oldName) done.name = oldName;
    await status(done);
    // The original's proxy is usually still there; if not, the next rebuild or the window makes it.
    let proxy = null;
    try {
      proxy = await api.readJson(bucket, proxyObject(fileId, updated.md5Checksum) + '.json');
    } catch (e) {
      console.warn(`Could not look for the original's proxy: ${e.message}`);
    }
    await ready(fileId, proxy && proxy.state === 'done' ? READY.yes : '');
    return done;
  } catch (e) {
    console.error(`Failed to undo the trim of ${fileId}: ${e.message}`);
    await failed(status, 'undo', e);
    throw e;
  }
}

async function failed(status, action, e) {
  try {
    await status({ state: 'error', action, message: (e instanceof Refusal ? e.message : e.message).slice(0, 500), refused: e instanceof Refusal });
  } catch (e2) {
    console.error('Could not write the error: ' + e2.message);
  }
}

async function main(env) {
  const mode = env.MODE || 'proxy';
  const needs = { proxy: ['BUCKET', 'FILE_ID', 'OBJECT'], trim: ['BUCKET', 'FILE_ID', 'OBJECT', 'IN_FRAME', 'OUT_FRAME', 'EXPECTED_MD5'],
    undo: ['BUCKET', 'FILE_ID', 'OBJECT', 'EXPECTED_MD5'] }[mode];
  if (!needs) throw new Error('Unknown MODE: ' + mode);
  const missing = needs.filter((k) => !env[k]);
  if (missing.length) throw new Error('Not set: ' + missing.join(', '));
  console.log(`${mode} of ${env.FILE_ID} (status gs://${env.BUCKET}/${env.OBJECT}.json), requested by ${env.REQUESTED_BY || 'unknown'}`);
  const args = { fileId: env.FILE_ID, bucket: env.BUCKET, object: env.OBJECT, requestedBy: env.REQUESTED_BY,
    expectedMd5: env.EXPECTED_MD5, inFrame: Number(env.IN_FRAME), outFrame: Number(env.OUT_FRAME), runId: env.RUN_ID,
    target: env.TARGET ? JSON.parse(env.TARGET) : null };
  const api = googleApi();
  const ready = readyWriter(api, env.SPREADSHEET_ID ? { spreadsheetId: env.SPREADSHEET_ID, sheetName: env.SHEET_NAME || 'Video Inbox' } : null);
  const deps = { api, fontFile: env.FONT_FILE || '', ready };
  if (mode === 'trim') await trim(args, deps);
  else if (mode === 'undo') await undo(args, deps);
  else await run(args, deps);
}

if (require.main === module) {
  main(process.env).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { run, trim, undo, main, proxyObject, readyWriter, TRIM_KEYS, READY, READY_HEADER };
