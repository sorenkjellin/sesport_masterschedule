// The Cloud Run job's entry point. The Asset Manager (Video → Visa vald video) starts it with
// FILE_ID (the Drive file) and OBJECT (where the proxy goes in the bucket, without extension).
// It writes, in BUCKET:
//   OBJECT.mp4   the proxy (proxy.js)
//   OBJECT.json  its status, which the Asset Manager reads while the dialog waits:
//                { state: 'working', percent, updated }   while it is being made (every 10 s)
//                { state: 'done', fps, frames, start, …, updated }   once OBJECT.mp4 is there
//                { state: 'error', message, updated }      when it failed
// The bucket's lifecycle rule deletes both after 30 days; the next view makes them again.
//
// Settings (environment variables): BUCKET (set when deploying), FILE_ID, OBJECT and REQUESTED_BY
// (set per run), FONT_FILE (set in the Dockerfile).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeProxy } = require('./proxy');
const { googleApi, driveRelay } = require('./google');

const PROGRESS_EVERY_MS = 10000;

/**
 * Makes the proxy of fileId and writes it and its status to bucket/object.
 * deps: api (googleApi()), relay (driveRelay), make (makeProxy), now, tmpDir, fontFile.
 */
async function run({ fileId, bucket, object }, { api, relay = driveRelay, make = makeProxy, now = () => new Date(),
  tmpDir = os.tmpdir(), fontFile = '', source } = {}) {
  const status = (value) => api.writeJson(bucket, object + '.json', Object.assign({}, value, { updated: now().toISOString() }));
  const output = path.join(tmpDir, `proxy-${process.pid}-${Date.now()}.mp4`);
  let relayed;
  try {
    await status({ state: 'working', percent: 0 });
    relayed = await relay({ fileId, source, token: api.token });
    let last = 0;
    let pending = Promise.resolve();
    const info = await make({
      input: relayed.url,
      output,
      fontFile,
      onProgress: (fraction) => {
        if (Date.now() - last < PROGRESS_EVERY_MS) return;
        last = Date.now();
        const percent = Math.min(99, Math.floor(fraction * 100));
        // Progress is a courtesy: a failed write does not stop the proxy.
        pending = pending.then(() => status({ state: 'working', percent })).catch((e) => console.warn('Progress not written: ' + e.message));
      },
    });
    await pending;
    await api.uploadFile(bucket, object + '.mp4', output, 'video/mp4');
    await status(Object.assign({ state: 'done' }, info));
    console.log(`Made gs://${bucket}/${object}.mp4: ${info.frames} frames at ${info.fps}, ${info.width}x${info.height}`);
    return info;
  } catch (e) {
    console.error(`Failed to make the proxy of ${fileId}: ${e.message}`);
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

async function main(env) {
  const missing = ['BUCKET', 'FILE_ID', 'OBJECT'].filter((k) => !env[k]);
  if (missing.length) throw new Error('Not set: ' + missing.join(', '));
  console.log(`Proxy of ${env.FILE_ID} to gs://${env.BUCKET}/${env.OBJECT}, requested by ${env.REQUESTED_BY || 'unknown'}`);
  await run({ fileId: env.FILE_ID, bucket: env.BUCKET, object: env.OBJECT },
    { api: googleApi(), fontFile: env.FONT_FILE || '' });
}

if (require.main === module) {
  main(process.env).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { run, main };
