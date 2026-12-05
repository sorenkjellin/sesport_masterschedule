// A client for the delivery API, written from docs/ingest-api/supplier-guide.md and openapi.yaml
// only, as a supplier would. Where it has to guess, the guide is missing something.
//
// No dependencies: Node's fetch, fs and crypto.
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');

// Each chunk but the last must be a multiple of 256 KiB (the guide: "64 MiB or more works well").
const CHUNK = 64 * 1024 * 1024;
const QUANTUM = 256 * 1024;
const RETRIES = 8;
const FINAL = new Set(['checked', 'failed']);

class ApiError extends Error {
  constructor(status, body, what) {
    const errors = body && Array.isArray(body.errors) ? body.errors : [];
    super(`${what} failed (${status})${errors.length ? ': ' + errors.join('; ') : ''}`);
    this.status = status;
    this.errors = errors;
  }
}

/** An upload error not worth retrying. */
class Refused extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The base64 MD5 of a file, as `openssl md5 -binary FILE | base64`. onProgress(bytesRead). */
function md5File(path, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    let read = 0;
    fs.createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })
      .on('data', (b) => { hash.update(b); read += b.length; onProgress(read); })
      .on('error', reject)
      .on('end', () => resolve(hash.digest('base64')));
  });
}

/** The API calls in the guide. options: { api, key, fetch }. */
function deliveryApi({ api, key, fetch: fetchFn = fetch }) {
  const base = api.replace(/\/+$/, '');
  async function call(method, path, body, what) {
    const res = await fetchFn(base + path, {
      method,
      headers: Object.assign({ Authorization: 'Bearer ' + key }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
    if (!res.ok) throw new ApiError(res.status, json, what);
    if (!json) throw new Error(`${what}: the answer was not JSON`);
    return { status: res.status, body: json };
  }
  return {
    sports: async () => (await call('GET', '/v1/sports', null, 'Listing sports')).body.sports,
    intentions: async () => (await call('GET', '/v1/intentions', null, 'Listing intentions')).body.intentions,
    /** Resolves { created (true for 201, false for 200), delivery }. */
    announce: async (delivery) => {
      const r = await call('POST', '/v1/deliveries', delivery, 'Announcing the clip');
      return { created: r.status === 201, delivery: r.body };
    },
    get: async (id) => (await call('GET', '/v1/deliveries/' + encodeURIComponent(id), null, 'Fetching the delivery')).body,
    find: async (externalId) =>
      (await call('GET', '/v1/deliveries?externalId=' + encodeURIComponent(externalId), null, 'Finding the delivery')).body,
  };
}

/** How many bytes the upload address has: from a 308's Range header ("bytes=0-N"), else 0. */
function receivedFrom(res) {
  const m = /bytes=0-(\d+)/.exec(res.headers.get('range') || '');
  return m ? Number(m[1]) + 1 : 0;
}

/**
 * Uploads a file to a resumable upload address, in chunks, resuming after a dropped connection or
 * a 5xx by asking how much arrived ("Content-Range: bytes *\/SIZE"). Resolves when the address
 * answers 200 or 201. onProgress(bytesConfirmed).
 */
async function uploadFile(uploadUrl, path, { fetch: fetchFn = fetch, chunk = CHUNK, onProgress = () => {}, onRetry = () => {} } = {}) {
  if (chunk % QUANTUM) throw new Error('The chunk size must be a multiple of 256 KiB');
  const size = fs.statSync(path).size;
  const fd = fs.openSync(path, 'r');
  let offset = 0;
  let failures = 0;
  try {
    const status = async () => {
      const res = await fetchFn(uploadUrl, { method: 'PUT', headers: { 'Content-Length': '0', 'Content-Range': `bytes */${size}` } });
      await res.arrayBuffer();
      if (res.status === 200 || res.status === 201) return { done: true };
      if (res.status === 308) return { done: false, offset: receivedFrom(res) };
      throw new Error(`Asking how much arrived failed (${res.status})`);
    };
    while (true) {
      try {
        const length = Math.min(chunk, size - offset);
        const buf = Buffer.alloc(length);
        if (length) fs.readSync(fd, buf, 0, length, offset);
        const range = size === 0 ? 'bytes */0' : `bytes ${offset}-${offset + length - 1}/${size}`;
        const res = await fetchFn(uploadUrl, { method: 'PUT', headers: { 'Content-Range': range }, body: buf });
        const text = await res.text();
        if (res.status === 200 || res.status === 201) { onProgress(size); return; }
        if (res.status === 308) {
          offset = receivedFrom(res);
          failures = 0;
          onProgress(offset);
          continue;
        }
        if (res.status >= 500 || res.status === 429) throw new Error(`The upload answered ${res.status}`);
        // 4xx: the address has expired (404/410) or refuses the file. Not worth retrying.
        throw new Refused(`The upload was refused (${res.status}): ${text.slice(0, 200)}`);
      } catch (e) {
        if (e instanceof Refused) throw e;
        if (e.message === 'fetch failed') {
          e = new Error('The connection broke' + (e.cause && e.cause.code ? ` (${e.cause.code})` : ''));
        }
        if (++failures > RETRIES) throw new Error(`Gave up after ${RETRIES} retries: ${e.message}`);
        const wait = Math.min(30000, 500 * 2 ** (failures - 1));
        onRetry(e, failures, wait);
        await sleep(wait);
        try {
          const s = await status();
          if (s.done) { onProgress(size); return; }
          offset = s.offset;
          onProgress(offset);
        } catch (e2) { /* the next round retries again */ }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Polls a delivery until it is checked or failed (or until timeoutMs). onChange(delivery) on each change. */
async function follow(api, id, { intervalMs = 15000, timeoutMs = 60 * 60 * 1000, onChange = () => {} } = {}) {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (true) {
    const d = await api.get(id);
    const sig = JSON.stringify([d.status, d.technical, d.review, d.error]);
    if (sig !== last) { last = sig; onChange(d); }
    if (FINAL.has(d.status)) return d;
    if (Date.now() > until) return d;
    await sleep(intervalMs);
  }
}

/** Checks metadata as the guide describes, before announcing. Returns a list of problems. */
function checkMetadata(m) {
  const errors = [];
  for (const f of ['title', 'sport']) if (!m[f] || !String(m[f]).trim()) errors.push(`${f} is required`);
  if (!m.rights || typeof m.rights !== 'object') errors.push('rights is required ({} means all rights)');
  // The guide: up to 100 characters, counted in bytes with the field's key.
  for (const f of ['title', 'sport', 'league', 'intention', 'editor']) {
    if (m[f] && Buffer.byteLength(String(m[f])) > 100) errors.push(`${f} is longer than 100 bytes (å, ä, ö count twice)`);
  }
  if (m.description && m.description.length > 2000) errors.push('description is longer than 2,000 characters');
  const r = m.rights || {};
  for (const t of r.territories || []) if (!/^[A-Z]{2}$/.test(t)) errors.push(`territory "${t}" is not a two-letter country code`);
  for (const p of r.platforms || []) if (!['linear', 'streaming', 'social'].includes(p)) errors.push(`platform "${p}" is not linear, streaming or social`);
  for (const d of ['from', 'to']) if (r[d] && !/^\d{4}-\d{2}-\d{2}$/.test(r[d])) errors.push(`rights.${d} is not YYYY-MM-DD`);
  if (r.from && r.to && r.to < r.from) errors.push('rights.to is before rights.from');
  return errors;
}

module.exports = { deliveryApi, uploadFile, md5File, follow, checkMetadata, ApiError, CHUNK, QUANTUM };
