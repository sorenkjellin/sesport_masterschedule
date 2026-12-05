// The copy job: moves a received file from the bucket into Inbox/Video, with the delivery's metadata
// on it, then deletes it from the bucket. Started by the service for one delivery (DELIVERY_ID).
//
// The file goes in 64 MiB pieces, read from Cloud Storage and sent to a Drive resumable upload; a
// piece that fails is sent again from where Drive says it got to.
'use strict';
const path = require('node:path');

const CHUNK = 64 * 1024 * 1024;
const RETRIES = 8;
const CONTENT_TYPES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The Drive properties a delivered file carries (they stay with it when it is moved). */
function driveProperties(d) {
  const m = d.metadata;
  const r = m.rights || {};
  const p = {
    'sesport.delivery': d.id,
    'sesport.supplier': d.internal.supplier,
    'sesport.externalId': d.externalId,
    'sesport.title': m.title,
    'sesport.sport': m.sport,
    'sesport.league': m.league || '',
    // What the clip is for: the Video Profile the Asset Manager checks it against.
    'sesport.intention': m.intention || '',
    'sesport.editor': m.editor || '',
    'sesport.territories': (r.territories || []).join(','),
    'sesport.platforms': (r.platforms || []).join(','),
    'sesport.rightsFrom': r.from || '',
    'sesport.rightsTo': r.to || '',
  };
  for (const k of Object.keys(p)) if (p[k] === '') delete p[k];
  return p;
}

const rangeEnd = (res) => {
  const m = /bytes=0-(\d+)/.exec(res.headers.get('range') || '');
  return m ? Number(m[1]) + 1 : 0;
};

/** Copies size bytes of bucket/object to a Drive upload address. Resolves Drive's file resource. */
async function copyToDrive(api, bucket, object, size, session, { chunk = CHUNK, log = () => {} } = {}) {
  let offset = 0;
  let failures = 0;
  while (true) {
    try {
      const end = Math.min(offset + chunk, size) - 1;
      const body = await api.storage.readRange(bucket, object, offset, end);
      const res = await api.drive.put(session, { 'Content-Range': `bytes ${offset}-${end}/${size}` }, body);
      if (res.status === 200 || res.status === 201) return res.json();
      await res.arrayBuffer();
      if (res.status === 308) { offset = rangeEnd(res); failures = 0; continue; }
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`Drive refused the upload (${res.status})`), { fatal: true });
      throw new Error(`Drive answered ${res.status}`);
    } catch (e) {
      if (e.fatal || ++failures > RETRIES) throw e;
      log(`Copy: ${e.message}; resuming (try ${failures})`);
      await sleep(Math.min(30000, 1000 * 2 ** (failures - 1)));
      try {
        const res = await api.drive.put(session, { 'Content-Range': `bytes */${size}` });
        if (res.status === 200 || res.status === 201) return res.json();
        await res.arrayBuffer();
        if (res.status === 308) offset = rangeEnd(res);
      } catch (e2) { /* tried again next round */ }
    }
  }
}

/** Runs the copy for one delivery. cfg: { bucket, inboxFolderId }. */
async function copyDelivery(api, store, cfg, id, { log = console.log, chunk } = {}) {
  const d = await store.get(id);
  if (!d) throw new Error(`No delivery ${id}`);
  if (d.status !== 'received') { log(`${id} is ${d.status}: nothing to copy`); return d; }
  try {
    const meta = await api.storage.metadata(cfg.bucket, d.internal.object);
    if (!meta) throw new Error('the uploaded file is gone from the bucket');
    const contentType = CONTENT_TYPES[path.extname(d.internal.filename).toLowerCase()] || 'application/octet-stream';
    const session = await api.drive.startUpload({
      name: d.internal.filename, parent: cfg.inboxFolderId, description: d.metadata.description || '',
      properties: driveProperties(d), size: meta.size, contentType,
    });
    const started = Date.now();
    const file = await copyToDrive(api, cfg.bucket, d.internal.object, meta.size, session, { chunk, log });
    log(`${id}: ${meta.size} bytes copied to Drive file ${file.id} in ${Math.round((Date.now() - started) / 1000)} s`);
    const after = await store.update(id, (x) => {
      if (x.status !== 'received') return false;
      x.status = 'in_inbox';
      x.internal.driveFileId = file.id;
      return true;
    });
    await api.storage.remove(cfg.bucket, d.internal.object);
    return after;
  } catch (e) {
    log(`${id}: copying failed: ${e.message}`);
    await store.update(id, (x) => {
      if (x.status !== 'received') return false;
      x.status = 'failed';
      x.error = 'Copying the file into our inbox failed. Please tell us the delivery id.';
      x.internal.copyError = e.message;
      return true;
    });
    throw e;
  }
}

module.exports = { copyDelivery, copyToDrive, driveProperties, CONTENT_TYPES };
