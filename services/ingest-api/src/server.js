// The delivery API (docs/ingest-api/openapi.yaml): GET /v1/sports, GET /v1/intentions, POST /v1/deliveries,
// GET /v1/deliveries/{id} and GET /v1/deliveries?externalId=…, plus POST /internal/uploaded, where
// Pub/Sub tells the service that Cloud Storage has a complete upload, and POST /internal/sweep, where
// Cloud Scheduler has the open deliveries checked every minute (sweep.js: verdicts and callbacks).
//
// A delivery moves on in two ways, so it never hangs on one of them: by that Pub/Sub message, and
// whenever it is read (GET), which looks for the finished upload itself. Either way:
//   awaiting_upload → received (size and MD5 checked) → the copy job is started → in_inbox (copy.js)
//   awaiting_upload → failed, when the upload address expired with no file (POST again for a new one)
'use strict';
const path = require('node:path');
const { checkNewDelivery, matchSport, sportsFromRows, matchIntention, intentionsFromRows } = require('./validate');
const { publicView, newId } = require('./deliveries');
const { supplierFor } = require('./suppliers');
const { CONTENT_TYPES } = require('./copy');
const { sweep } = require('./sweep');

const BODY_LIMIT = 64 * 1024;
const LISTS_TTL_MS = 5 * 60 * 1000;
// Cloud Storage keeps an upload address for a week; we promise an hour less.
const UPLOAD_LIFETIME_MS = 7 * 24 * 3600 * 1000 - 3600 * 1000;
const EXPIRED = 'The upload address expired before the file arrived. POST the same externalId again for a new one.';

/**
 * deps: { api (google.js), store (deliveries.js), suppliers (suppliers.js list), verifyPush (pushAuth.js),
 *   cfg: { bucket, project, region, copyJob, spreadsheetId, sportsRange, inboxSpreadsheetId, inboxSheet,
 *          intentionsRange },
 *   now, log, callbackFetch (replaces fetch for callbacks, in tests) }
 */
function deliveryService(deps) {
  const { api, store, cfg } = deps;
  const now = deps.now || (() => new Date());
  const log = deps.log || ((...a) => console.log(...a));
  /** A list read from a spreadsheet, kept for 5 minutes; after a failed read, the last one (or []). */
  function cachedList(what, read) {
    let cache = { at: 0, value: [] };
    return async () => {
      if (Date.now() - cache.at < LISTS_TTL_MS) return cache.value;
      try {
        cache = { at: Date.now(), value: await read() };
      } catch (e) {
        log(`${what} not read: ${e.message}`);
        cache.at = Date.now() - LISTS_TTL_MS + 30000; // try again in half a minute
      }
      return cache.value;
    };
  }
  // The master schedule's sports and leagues; the Asset Manager's Video Profiles (column A).
  const sports = cachedList('Sports (the master schedule)',
    async () => sportsFromRows(await api.sheets.values(cfg.spreadsheetId, cfg.sportsRange)));
  const intentions = cachedList('Intentions (Video Profiles)',
    async () => intentionsFromRows(await api.sheets.values(cfg.inboxSpreadsheetId, cfg.intentionsRange || "'Video Profiles'!A2:A")));

  async function newUploadAddress(d) {
    const ext = path.extname(d.internal.filename).toLowerCase();
    d.uploadUrl = await api.storage.startUpload(cfg.bucket, d.internal.object, {
      size: d.internal.size, contentType: CONTENT_TYPES[ext] || 'application/octet-stream', metadata: { delivery: d.id },
    });
    d.uploadExpires = new Date(now().getTime() + UPLOAD_LIFETIME_MS).toISOString();
  }

  /** Starts the copy job for a received delivery, once (internal.copyStarted). */
  async function startCopy(id) {
    const d = await store.update(id, (x) => {
      if (x.status !== 'received' || x.internal.copyStarted) return false;
      x.internal.copyStarted = now().toISOString();
      return true;
    });
    if (!d || !d.changed) return;
    try {
      await api.run.startJob({ project: cfg.project, region: cfg.region, job: cfg.copyJob, env: { DELIVERY_ID: id } });
      log(`${id}: copy job started`);
    } catch (e) {
      log(`${id}: the copy job did not start: ${e.message}`);
      await store.update(id, (x) => { if (x.status !== 'received') return false; delete x.internal.copyStarted; return true; });
    }
  }

  /** The upload of a delivery is complete in the bucket: check it, and move on. */
  async function uploaded(id) {
    const d = await store.get(id);
    if (!d || d.status !== 'awaiting_upload') { if (d && d.status === 'received') await startCopy(id); return; }
    const meta = await api.storage.metadata(cfg.bucket, d.internal.object);
    if (!meta) return;
    let error = '';
    if (meta.size !== d.internal.size) error = `The file is ${meta.size} bytes, not ${d.internal.size} as announced.`;
    else if (d.internal.md5 && meta.md5Hash !== d.internal.md5) error = "The file's MD5 does not match the one announced.";
    const after = await store.update(id, (x) => {
      if (x.status !== 'awaiting_upload') return false;
      if (error) { x.status = 'failed'; x.error = error; } else { x.status = 'received'; x.received = now().toISOString(); }
      return true;
    });
    if (!after || !after.changed) return;
    log(`${id}: ${after.status}${error ? ' – ' + error : ''}`);
    if (error) await api.storage.remove(cfg.bucket, d.internal.object);
    else await startCopy(id);
  }

  /** Moves a delivery on if it can be (on every read); returns it as it is then. */
  async function progress(d) {
    if (d.status === 'awaiting_upload') {
      await uploaded(d.id);
      d = await store.get(d.id);
      if (d.status === 'awaiting_upload' && Date.parse(d.uploadExpires) < now().getTime()) {
        d = await store.update(d.id, (x) => {
          if (x.status !== 'awaiting_upload') return false;
          x.status = 'failed'; x.error = EXPIRED; x.internal.expired = true;
          return true;
        });
      }
    } else if (d.status === 'received' && !d.internal.copyStarted) {
      await startCopy(d.id);
      d = await store.get(d.id);
    }
    return d;
  }

  async function announce(supplier, body) {
    const checked = checkNewDelivery(body, supplier);
    if (checked.errors) return [checked.status, { errors: checked.errors }];
    const c = checked.delivery;
    const existing = await store.findByExternalId(supplier.name, c.externalId);
    if (existing) {
      if (existing.status === 'failed' && existing.internal.expired) {
        // A new address for the same file. Should two such requests cross, one address is never used.
        const fresh = { id: existing.id, internal: existing.internal };
        await newUploadAddress(fresh);
        const d = await store.update(existing.id, (x) => {
          if (x.status !== 'failed' || !x.internal.expired) return false;
          x.status = 'awaiting_upload'; delete x.error; delete x.internal.expired;
          x.uploadUrl = fresh.uploadUrl; x.uploadExpires = fresh.uploadExpires;
          return true;
        });
        return [200, publicView(d)];
      }
      return [200, publicView(await progress(existing))];
    }
    const id = newId();
    const t = now().toISOString();
    const metadata = c.metadata;
    const notes = matchSport(metadata, await sports()).concat(matchIntention(metadata, await intentions()));
    const d = {
      id, externalId: c.externalId, status: 'awaiting_upload', created: t, updated: t, metadata, notes,
      review: { state: 'pending' },
      internal: { supplier: supplier.name, filename: c.filename, size: c.size, md5: c.md5 || '', callbackUrl: c.callbackUrl || '',
        object: `uploads/${id}/${c.filename}` },
    };
    await newUploadAddress(d);
    const r = await store.create(d);
    if (!r.created) return [200, publicView(await progress(r.delivery))];
    log(`${id}: announced by ${supplier.name} (${c.externalId}), ${c.size} bytes`);
    return [201, publicView(d)];
  }

  async function readBody(req) {
    const parts = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > BODY_LIMIT) throw Object.assign(new Error('the body is too large'), { status: 413 });
      parts.push(c);
    }
    return Buffer.concat(parts).toString('utf8');
  }

  async function route(req) {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/internal/uploaded') {
      if (!(await deps.verifyPush(req.headers.authorization))) return [403, { errors: ['not from our subscription'] }];
      const msg = JSON.parse((await readBody(req)) || '{}').message || {};
      const a = msg.attributes || {};
      const m = /^uploads\/(dlv_[0-9a-f]{16})\//.exec(a.objectId || '');
      if (a.eventType === 'OBJECT_FINALIZE' && a.bucketId === cfg.bucket && m) await uploaded(m[1]);
      return [204, null];
    }
    if (req.method === 'POST' && url.pathname === '/internal/sweep') {
      if (!(await deps.verifyPush(req.headers.authorization))) return [403, { errors: ['not from our scheduler'] }];
      await readBody(req);
      return [200, await sweep({ api, store, cfg, suppliers: deps.suppliers, now, log, callbackFetch: deps.callbackFetch })];
    }
    // Not /healthz: Cloud Run keeps paths ending in z for itself.
    if (url.pathname === '/health') return [200, { ok: true }];

    const supplier = supplierFor(deps.suppliers, req.headers.authorization);
    if (!supplier) return [401, { errors: ['no key, or a key that is not valid'] }];
    if (req.method === 'GET' && url.pathname === '/v1/sports') return [200, { sports: await sports() }];
    if (req.method === 'GET' && url.pathname === '/v1/intentions') return [200, { intentions: await intentions() }];
    if (req.method === 'POST' && url.pathname === '/v1/deliveries') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) {
        if (e.status) throw e;
        return [400, { errors: ['the body is not valid JSON'] }];
      }
      return announce(supplier, body);
    }
    let d = null;
    const one = /^\/v1\/deliveries\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && one) d = await store.get(decodeURIComponent(one[1]));
    else if (req.method === 'GET' && url.pathname === '/v1/deliveries' && url.searchParams.get('externalId')) {
      d = await store.findByExternalId(supplier.name, url.searchParams.get('externalId'));
    } else return [404, { errors: ['no such address'] }];
    if (!d || d.internal.supplier !== supplier.name) return [404, { errors: ['no such delivery of yours'] }];
    return [200, publicView(await progress(d))];
  }

  async function handle(req, res) {
    let status, body;
    try {
      [status, body] = await route(req);
    } catch (e) {
      status = e.status === 413 ? 413 : 500;
      body = { errors: [status === 413 ? e.message : 'something went wrong on our side; try again'] };
      if (status === 500) log(`${req.method} ${req.url.split('?')[0]}: ${e.stack || e.message}`);
    }
    res.writeHead(status, body === null ? {} : { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body === null ? '' : JSON.stringify(body));
  }

  return { handle, uploaded, progress, announce, sports, intentions };
}

module.exports = { deliveryService, UPLOAD_LIFETIME_MS };
