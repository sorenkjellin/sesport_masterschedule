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
// trim: cuts FILE_ID to the frames IN_FRAME to OUT_FRAME (trim.js), and with TARGET (JSON,
//   convert.js) also converts it in the same pass (another codec, container, size or audio layout,
//   as picked from a profile by the Asset Manager), into a NEW clip next to the original, named
//   after it ("-TRIM", "-TRANSCODE"). The original is left as it is. Then makes the new clip's proxy.
//   EXPECTED_MD5: the content the person picked the frames in. TRIMMED: '0' when the frames are
//   the whole clip (a conversion only). Its status goes to OBJECT.json as above, with action 'trim'
//   or 'convert', step, and when done the new clip's id and name. Nothing writes MXF: an MXF
//   trimmed is written as a .mov.
//
// images: normalises the images in FOLDER_ID to 1920 × 1080 or 720 × 1080 in place (images.js);
//   its status goes to OBJECT.json.
//
// The bucket's lifecycle rule deletes everything in it after 30 days.
//
// When SPREADSHEET_ID is set, the clip's "Ready for edit" cell in Video Inbox follows along (as the
// probe job writes Probe status): "Working on it..." while its proxy is being made (or the clip
// is there, "Error: …" when making it failed. A clip with no row there (gone from the inbox, or not
// listed yet) is skipped.
//
// Settings (environment variables): BUCKET and SPREADSHEET_ID (set when deploying), SHEET_NAME
// (default Video Inbox), MODE, FILE_ID (FOLDER_ID for images), OBJECT,
// REQUESTED_BY, and for trim IN_FRAME, OUT_FRAME, TRIMMED, EXPECTED_MD5 and TARGET (optional), and
// RUN_ID, written in the status so the window knows it is this run's (set per run), FONT_FILE (set
// in the Dockerfile).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeProxy, runCommand, countArgs } = require('./proxy');
const { describeForTrim, formatOf, trimArgs, INTRA } = require('./trim');
const { CONTAINERS, unsupported, convertArgs, framesWritten } = require('./convert');
const { googleApi, driveRelay } = require('./google');
const { normaliseImages } = require('./images');

const PROGRESS_EVERY_MS = 10000;
const CONTENT_TYPES = { mov: 'video/quicktime', mp4: 'video/mp4' };
// The Video Inbox column, and what it says (the Asset Manager writes "Waiting to start job..." when
// it starts the job: apps/video-assets/src/player.js).
const READY_HEADER = 'Ready for edit';
const READY = { working: 'Working on it...', yes: 'Yes' };

/**
 * A ready(fileId, text) function writing the clip's Ready for edit cell; a failure is only logged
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

// What a new clip takes over from the one it was made from (Drive properties): its intention, and
// what a supplier delivered it with through the ingest API (services/ingest-api/src/copy.js), so
// the Asset Manager validates it for the same purpose and shows the same metadata. Not its probe
// results: the new clip gets its own. A copy of a delivered clip also says which delivered file it
// was made from (sesport.copyOf: the first one, for a copy of a copy), so the delivery's review can
// tell the original from its copies (the Asset Manager's Delivery Log).
const INHERITED = ['sesport.intention', 'sesport.delivery', 'sesport.supplier', 'sesport.externalId', 'sesport.title',
  'sesport.sport', 'sesport.league', 'sesport.editor', 'sesport.territories', 'sesport.platforms', 'sesport.rightsFrom',
  'sesport.rightsTo', 'sesport.copyOf'];
function inherited(file) {
  const properties = file.properties || {};
  const out = {};
  for (const k of INHERITED) if (properties[k]) out[k] = properties[k];
  if (out['sesport.delivery'] && !out['sesport.copyOf']) out['sesport.copyOf'] = file.id;
  return out;
}

/**
 * The new clip's Drive description: what was done to it, after the original's own description when
 * it was delivered through the ingest API (there it is the supplier's description of the content).
 */
function madeDescription(file, done) {
  const supplied = file.properties && file.properties['sesport.delivery'] ? String(file.description || '').trim() : '';
  return supplied ? `${supplied}\n\n${done}` : done;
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

/** The name of the new clip: the original's, with what was done added and the container's extension. */
function madeName(name, { trimmed, converted }, ext) {
  const base = String(name).replace(/\.[^.]+$/, '');
  return base + (trimmed ? '-TRIM' : '') + (converted ? '-TRANSCODE' : '') + ext;
}

/**
 * Trims fileId to the frames inFrame..outFrame (trimmed: whether that is less than the whole clip),
 * and converts it to target if given, into a NEW clip next to the original, which is left as it is:
 * "Elitloppet.mov" becomes "Elitloppet-TRIM.mov", "Elitloppet-TRANSCODE.mp4" or
 * "Elitloppet-TRIM-TRANSCODE.mp4" (with -2, -3 … when the folder has that name already). Then makes
 * the new clip's proxy. The new clip is an upload like any other: the Asset Manager's watcher lists it
 * in Video Inbox, mails about it and probes it. deps as for run, plus exec (runs ffmpeg and ffprobe;
 * tests replace it).
 */
async function trim({ fileId, bucket, object, inFrame, outFrame, trimmed = true, expectedMd5, requestedBy, runId, target }, { api,
  relay = driveRelay, make = makeProxy, exec = runCommand, now = () => new Date(), tmpDir = os.tmpdir(), fontFile = '', source } = {}) {
  const status = statusWriter(api, bucket, object + '.json', now, runId);
  const action = target ? 'convert' : 'trim';
  let relayed;
  let output;
  try {
    await status({ state: 'working', action, step: 'trim', percent: 0 });
    const file = await api.getFile(fileId, 'id,name,mimeType,md5Checksum,parents,properties,description');
    if (file.md5Checksum !== expectedMd5) {
      throw new Refusal('Klippet har ändrats sedan fönstret öppnades. Stäng och öppna det igen.');
    }
    const { format, ext } = target ? { format: target.container, ext: CONTAINERS[target.container].ext } : formatOf(file.name);
    output = path.join(tmpDir, `trim-${process.pid}-${Date.now()}${ext}`);
    relayed = await relay({ fileId, source, token: api.token });
    const original = describeForTrim(JSON.parse(await exec('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams',
      '-show_format', relayed.url])));
    const why = target ? unsupported(original, target) : '';
    if (why) throw new Refusal(why);
    const count = outFrame - inFrame + 1;
    const seconds = count / original.rate.fps;
    console.log(`${target ? `Converting "${file.name}" (${original.codec}) to ${target.label}` : `Trimming "${file.name}" (${original.codec})`}, ` +
      `frames ${inFrame}–${outFrame} (${count} frames), requested by ${requestedBy || 'unknown'}`);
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
    // At a new frame rate, the last frame may land either side of the end.
    const expected = framesWritten(count, original.rate.fps, target);
    if (Math.abs(Number(made.nb_read_packets) - expected) > (target && target.fps ? 1 : 0)) {
      throw new Error(`the new clip has ${made.nb_read_packets} frames, not ${expected}; nothing was saved`);
    }
    await status({ state: 'working', action, step: 'upload', percent: 0 });
    const parent = (file.parents || [])[0];
    if (!parent) throw new Error('the clip is in no folder that can be read');
    const wanted = madeName(file.name, { trimmed, converted: Boolean(target) }, ext);
    const name = await api.freeName(parent, wanted);
    const what = [trimmed ? `trimmad till bild ${inFrame}–${outFrame}` : '', target ? `konverterad till ${target.label}` : '']
      .filter(Boolean).join(' och ');
    const blob = await fs.openAsBlob(output);
    const created = await api.createFile({
      parent, name, body: blob, size: blob.size, contentType: CONTENT_TYPES[format],
      description: madeDescription(file,
        `${file.name}, ${what}, av ${requestedBy || 'okänd'} ${now().toISOString().slice(0, 16).replace('T', ' ')} UTC.`),
      properties: inherited(file),
    });
    console.log(`Saved "${name}" (${created.id}) next to "${file.name}"`);
    // The new clip's proxy, from the local file: it is ready to open when it reaches Video Inbox.
    await status({ state: 'working', action, step: 'proxy', percent: 0 });
    try {
      const target2 = proxyObject(created.id, created.md5Checksum);
      const proxyStatus = statusWriter(api, bucket, target2 + '.json', now);
      const proxyFile = output + '.proxy.mp4';
      try {
        const info = await make({ input: output, output: proxyFile, fontFile });
        await api.uploadFile(bucket, target2 + '.mp4', proxyFile, 'video/mp4');
        await proxyStatus(Object.assign({ state: 'done' }, info));
      } finally {
        fs.rmSync(proxyFile, { force: true });
      }
    } catch (e) {
      console.warn(`Saved, but the new clip's proxy was not made (Video Inbox makes it): ${e.message}`);
    }
    const done = { state: 'done', action, id: created.id, name, frames: Number(made.nb_read_packets) || expected, seconds: Math.floor(seconds + 1e-6) };
    await status(done);
    return done;
  } catch (e) {
    console.error(`Failed to ${action} ${fileId}: ${e.message}`);
    await failed(status, action, e);
    throw e;
  } finally {
    if (relayed) await relayed.close();
    if (output) fs.rmSync(output, { force: true });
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
  const needs = { proxy: ['BUCKET', 'FILE_ID', 'OBJECT'], images: ['BUCKET', 'FOLDER_ID', 'OBJECT'], trim: ['BUCKET', 'FILE_ID', 'OBJECT', 'IN_FRAME', 'OUT_FRAME', 'EXPECTED_MD5'] }[mode];
  if (!needs) throw new Error('Unknown MODE: ' + mode);
  const missing = needs.filter((k) => !env[k]);
  if (missing.length) throw new Error('Not set: ' + missing.join(', '));
  if (mode === 'images') {
    console.log(`images in ${env.FOLDER_ID} (status gs://${env.BUCKET}/${env.OBJECT}.json), requested by ${env.REQUESTED_BY || 'unknown'}`);
    await normaliseImages({ folderId: env.FOLDER_ID, bucket: env.BUCKET, object: env.OBJECT, runId: env.RUN_ID },
      { api: googleApi(), run: runCommand });
    return;
  }
  console.log(`${mode} of ${env.FILE_ID} (status gs://${env.BUCKET}/${env.OBJECT}.json), requested by ${env.REQUESTED_BY || 'unknown'}`);
  const args = { fileId: env.FILE_ID, bucket: env.BUCKET, object: env.OBJECT, requestedBy: env.REQUESTED_BY,
    expectedMd5: env.EXPECTED_MD5, inFrame: Number(env.IN_FRAME), outFrame: Number(env.OUT_FRAME), runId: env.RUN_ID,
    trimmed: env.TRIMMED !== '0',
    target: env.TARGET ? JSON.parse(env.TARGET) : null };
  const api = googleApi();
  const ready = readyWriter(api, env.SPREADSHEET_ID ? { spreadsheetId: env.SPREADSHEET_ID, sheetName: env.SHEET_NAME || 'Video Inbox' } : null);
  const deps = { api, fontFile: env.FONT_FILE || '', ready };
  if (mode === 'trim') await trim(args, deps);
  else await run(args, deps);
}

if (require.main === module) {
  main(process.env).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { run, trim, main, proxyObject, madeName, inherited, readyWriter, READY, READY_HEADER };
