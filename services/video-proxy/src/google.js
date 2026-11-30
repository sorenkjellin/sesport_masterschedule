// Drive and Cloud Storage for the proxy and trim job, over their REST APIs as the job's service account,
// without a client library (as in services/media-probe/src/google.js).
//
// ffmpeg reads the original through a small relay on 127.0.0.1 (driveRelay), which forwards each
// request to Drive with a fresh access token. Making a proxy of a long clip can take longer than a
// token lives, and ffmpeg's reconnects would otherwise fail with the token it started with. The
// token also stays out of ffmpeg's command line.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { Readable } = require('node:stream');

const DRIVE = 'https://www.googleapis.com/drive/v3/files/';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files/';
const STORAGE_UPLOAD = 'https://storage.googleapis.com/upload/storage/v1/b/';
// Drive with write access: a trim uploads a new version of the clip. What the job may touch is still
// decided by what is shared with its service account.
const SCOPES = ['https://www.googleapis.com/auth/drive', 'https://www.googleapis.com/auth/devstorage.read_write'];
const METADATA_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** An access token for the job's service account (the metadata server renews them before they expire). */
async function metadataToken(fetchFn) {
  const res = await fetchFn(METADATA_TOKEN + '?scopes=' + encodeURIComponent(SCOPES.join(',')),
    { headers: { 'Metadata-Flavor': 'Google' } });
  if (!res.ok) throw new Error(`No access token from the metadata server (${res.status})`);
  return (await res.json()).access_token;
}

/** The URL a Drive file's content is read from (with a token in an Authorization header). */
function driveDownloadUrl(id) {
  return DRIVE + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true';
}

/**
 * Starts the relay for one Drive file and resolves with { url, close }: ffmpeg reads url, and each
 * request (with its Range) goes to source (default: the file in Drive) with a fresh token.
 */
function driveRelay({ fileId, source, token, fetchFn = fetch }) {
  const target = source || driveDownloadUrl(fileId);
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const headers = { Authorization: 'Bearer ' + (await token()) };
      if (req.headers.range) headers.Range = req.headers.range;
      const upstream = await fetchFn(target, { method: req.method, headers, signal: controller.signal });
      const pass = {};
      for (const h of ['content-length', 'content-range', 'content-type', 'accept-ranges']) {
        const v = upstream.headers.get(h);
        if (v) pass[h] = v;
      }
      res.writeHead(upstream.status, pass);
      if (req.method === 'HEAD' || !upstream.body) { res.end(); return; }
      Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(String(e.message));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}/video`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

/**
 * options.fetch and options.token (an async function returning an access token) replace the real
 * ones in tests.
 */
function googleApi(options = {}) {
  const fetchFn = options.fetch || fetch;
  const token = options.token || (() => metadataToken(fetchFn));

  async function upload(bucket, object, body, contentType) {
    const url = STORAGE_UPLOAD + encodeURIComponent(bucket) + '/o?uploadType=media&name=' + encodeURIComponent(object);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + (await token()), 'Content-Type': contentType },
      body,
    });
    if (!res.ok) {
      throw new Error(`Uploading gs://${bucket}/${object} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
  }

  /** Uploads a local file to the bucket (one request; Cloud Storage takes up to 5 TB that way). */
  async function uploadFile(bucket, object, path, contentType) {
    await upload(bucket, object, await fs.openAsBlob(path), contentType);
  }

  /** Writes a small JSON object to the bucket, replacing what is there. */
  async function writeJson(bucket, object, value) {
    await upload(bucket, object, JSON.stringify(value), 'application/json');
  }

  async function call(url, init = {}) {
    const headers = Object.assign({}, init.headers, { Authorization: 'Bearer ' + (await token()) });
    const res = await fetchFn(url, Object.assign({}, init, { headers }));
    if (!res.ok) {
      const error = new Error(`${init.method || 'GET'} ${url.split('?')[0]} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      error.status = res.status;
      throw error;
    }
    return res;
  }

  /** A Drive file's metadata (fields, e.g. 'id,name,md5Checksum,headRevisionId,properties'). */
  async function getFile(fileId, fields) {
    const res = await call(DRIVE + encodeURIComponent(fileId) + '?supportsAllDrives=true&fields=' + encodeURIComponent(fields));
    return res.json();
  }

  /**
   * Uploads body (a Blob, or a web ReadableStream of size bytes) as a new version of a Drive file,
   * and sets properties on it (a value null removes one) in the same request. Drive keeps the
   * version before as an older version (Manage versions) for 30 days. Returns the file's fields.
   */
  async function uploadNewVersion(fileId, { body, size, contentType, properties, fields = 'id,md5Checksum,headRevisionId,size' }) {
    const start = await call(DRIVE_UPLOAD + encodeURIComponent(fileId) + '?uploadType=resumable&supportsAllDrives=true&fields=' +
      encodeURIComponent(fields), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType,
        'X-Upload-Content-Length': String(size) },
      body: JSON.stringify({ properties: properties || {} }),
    });
    const session = start.headers.get('location');
    if (!session) throw new Error('Drive gave no upload address');
    const init = { method: 'PUT', headers: { 'Content-Length': String(size), 'Content-Type': contentType }, body };
    if (typeof body.getReader === 'function') init.duplex = 'half'; // a stream
    const res = await fetchFn(session, init);
    if (!res.ok) throw new Error(`Uploading the new version failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }

  /** An older version's content as a fetch response (body and content-length); throws with status 404 when it is gone. */
  async function downloadRevision(fileId, revisionId) {
    return call(DRIVE + encodeURIComponent(fileId) + '/revisions/' + encodeURIComponent(revisionId) + '?alt=media');
  }

  return { token, uploadFile, writeJson, getFile, uploadNewVersion, downloadRevision };
}

module.exports = { googleApi, driveRelay, driveDownloadUrl };
