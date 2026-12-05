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
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
const STORAGE_UPLOAD = 'https://storage.googleapis.com/upload/storage/v1/b/';
// Drive with write access: a trim or conversion saves a new clip next to the original. What the job may touch is still
// decided by what is shared with its service account.
const SCOPES = ['https://www.googleapis.com/auth/drive', 'https://www.googleapis.com/auth/devstorage.read_write',
  'https://www.googleapis.com/auth/spreadsheets'];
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
   * Uploads body (a Blob of size bytes) as a new file called name in the folder parent (a resumable
   * upload, so it can be large), with a description and Drive properties. Returns its id and md5Checksum.
   */
  async function createFile({ parent, name, body, size, contentType, description, properties }) {
    const start = await call(DRIVE_UPLOAD.slice(0, -1) + '?uploadType=resumable&supportsAllDrives=true&fields=' + encodeURIComponent('id,name,md5Checksum'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType,
        'X-Upload-Content-Length': String(size) },
      body: JSON.stringify(Object.assign({ name, parents: [parent], mimeType: contentType, description: description || '' },
        properties && Object.keys(properties).length ? { properties } : {})),
    });
    const session = start.headers.get('location');
    if (!session) throw new Error('Drive gave no upload address');
    const res = await fetchFn(session, { method: 'PUT', headers: { 'Content-Length': String(size), 'Content-Type': contentType }, body });
    if (!res.ok) throw new Error(`Uploading "${name}" failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }

  /** name, or name-2, name-3 … (before the extension): the first no file in folder parent has. */
  async function freeName(parent, name) {
    const m = /^(.*?)(\.[^.]+)?$/.exec(name);
    for (let n = 1; n < 100; n++) {
      const candidate = n === 1 ? name : `${m[1]}-${n}${m[2] || ''}`;
      const q = `'${parent}' in parents and name = '${candidate.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and trashed = false`;
      const res = await call(DRIVE.slice(0, -1) + '?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=' + encodeURIComponent(q));
      if (!((await res.json()).files || []).length) return candidate;
    }
    throw new Error(`the folder has ${name} and 98 more like it`);
  }

  /**
   * A write(fileId, values) function: values maps column headers to what goes in them, written in
   * one request to the row whose column A holds fileId. Rows and headers are looked up on every
   * write, so the row is found after the tab has been rebuilt. Resolves false when fileId has no row.
   * (As in services/media-probe/src/google.js.)
   */
  function sheetRow({ spreadsheetId, sheetName }) {
    const base = SHEETS + encodeURIComponent(spreadsheetId) + '/values';
    const range = (r) => `'${sheetName.replace(/'/g, "''")}'!${r}`;
    return async function write(fileId, values) {
      const res = await call(`${base}:batchGet?ranges=${encodeURIComponent(range('1:1'))}&ranges=${encodeURIComponent(range('A:A'))}`);
      const [headerRows, ids] = (await res.json()).valueRanges.map((v) => v.values || []);
      const headers = (headerRows[0] || []).map((h) => String(h).trim().toLowerCase());
      const row = ids.findIndex((v, i) => i > 0 && v[0] === fileId);
      if (row < 0) return false;
      const data = Object.keys(values).map((name) => {
        const col = headers.indexOf(name.toLowerCase());
        if (col < 0) throw new Error(`No "${name}" column in ${sheetName}`);
        return { range: range(columnLetter(col + 1) + (row + 1)), values: [[values[name]]] };
      });
      await call(`${base}:batchUpdate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ valueInputOption: 'RAW', data }),
      });
      return true;
    };
  }

  /** A JSON object in the bucket, or null when it is not there. */
  async function readJson(bucket, object) {
    try {
      const res = await call('https://storage.googleapis.com/storage/v1/b/' + encodeURIComponent(bucket) + '/o/' +
        encodeURIComponent(object) + '?alt=media');
      return await res.json();
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /** The files and folders directly in a folder (not trashed), with what the image job needs. */
  async function listChildren(folderId) {
    const files = [];
    let pageToken = '';
    do {
      const q = `'${folderId}' in parents and trashed = false`;
      const res = await call(DRIVE.slice(0, -1) + '?supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives&pageSize=1000' +
        '&fields=' + encodeURIComponent('nextPageToken,files(id,name,mimeType,imageMediaMetadata(width,height,rotation))') +
        '&q=' + encodeURIComponent(q) + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
      const page = await res.json();
      files.push(...(page.files || []));
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  /** Saves a Drive file's content to a local path. */
  async function download(fileId, path) {
    const res = await call(driveDownloadUrl(fileId));
    fs.writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }

  /** Replaces a Drive file's content with a local file (a new version of the same file). */
  async function replaceContent(fileId, path, contentType) {
    await call(DRIVE_UPLOAD + encodeURIComponent(fileId) + '?uploadType=media&supportsAllDrives=true&fields=id', {
      method: 'PATCH', headers: { 'Content-Type': contentType }, body: fs.readFileSync(path),
    });
  }

  /** Deletes every version of a Drive file but the current one. Returns how many could not be deleted. */
  async function deleteOldRevisions(fileId) {
    const base = DRIVE + encodeURIComponent(fileId) + '/revisions';
    const revisions = (await (await call(base + '?fields=revisions(id)&pageSize=1000')).json()).revisions || [];
    let kept = 0;
    for (const r of revisions.slice(0, -1)) {
      try {
        await call(base + '/' + encodeURIComponent(r.id), { method: 'DELETE' });
      } catch (e) {
        kept++;
        console.error(`Version ${r.id} of ${fileId} not deleted: ${e.message}`);
      }
    }
    return kept;
  }

  return { token, uploadFile, writeJson, readJson, getFile, createFile, freeName, sheetRow,
    listChildren, download, replaceContent, deleteOldRevisions };
}

/** 1 -> "A", 27 -> "AA" */
function columnLetter(col) {
  let s = '';
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

module.exports = { googleApi, driveRelay, driveDownloadUrl, columnLetter };
