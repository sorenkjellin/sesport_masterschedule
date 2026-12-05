// Cloud Storage, Drive, Sheets and Cloud Run over their REST APIs, as the service's account, without
// a client library (as in services/video-proxy/src/google.js). The base addresses can be replaced, so
// the tests run everything against a fake Google on this computer.
'use strict';

const BASES = {
  storage: 'https://storage.googleapis.com',
  drive: 'https://www.googleapis.com',
  sheets: 'https://sheets.googleapis.com',
  run: 'https://run.googleapis.com',
};
const SCOPES = ['https://www.googleapis.com/auth/cloud-platform', 'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/spreadsheets.readonly'];
const METADATA_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** Access tokens from the metadata server, kept until a minute before they expire. */
function metadataTokens(fetchFn) {
  let cached = null;
  return async function token() {
    if (cached && cached.until > Date.now()) return cached.value;
    const res = await fetchFn(METADATA_TOKEN + '?scopes=' + encodeURIComponent(SCOPES.join(',')), { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new Error(`No access token from the metadata server (${res.status})`);
    const j = await res.json();
    cached = { value: j.access_token, until: Date.now() + (Number(j.expires_in) - 60) * 1000 };
    return cached.value;
  };
}

/** options: { fetch, token (async () => access token), bases (to replace BASES) } */
function googleApi(options = {}) {
  const fetchFn = options.fetch || fetch;
  const token = options.token || metadataTokens(fetchFn);
  const base = Object.assign({}, BASES, options.bases);
  const enc = encodeURIComponent;

  async function call(url, init = {}, okStatuses = []) {
    const headers = Object.assign({}, init.headers, { Authorization: 'Bearer ' + (await token()) });
    const res = await fetchFn(url, Object.assign({}, init, { headers }));
    if (!res.ok && !okStatuses.includes(res.status)) {
      const error = new Error(`${init.method || 'GET'} ${url.split('?')[0]} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      error.status = res.status;
      throw error;
    }
    return res;
  }
  const objectUrl = (bucket, object) => `${base.storage}/storage/v1/b/${enc(bucket)}/o/${enc(object)}`;

  const storage = {
    /** { value, generation } of a JSON object, or null when there is none. */
    async readJson(bucket, object) {
      const res = await call(objectUrl(bucket, object) + '?alt=media', {}, [404]);
      if (res.status === 404) { await res.arrayBuffer(); return null; }
      return { value: await res.json(), generation: res.headers.get('x-goog-generation') };
    },
    /**
     * Writes a JSON object. ifGenerationMatch: '0' only when there is none yet, a generation only
     * when it is still that one; otherwise the write fails with status 412. Returns the new generation.
     */
    async writeJson(bucket, object, value, ifGenerationMatch) {
      let url = `${base.storage}/upload/storage/v1/b/${enc(bucket)}/o?uploadType=media&name=${enc(object)}`;
      if (ifGenerationMatch !== undefined && ifGenerationMatch !== null) url += '&ifGenerationMatch=' + enc(ifGenerationMatch);
      const res = await call(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
      return String((await res.json()).generation);
    },
    /** { size, md5Hash, contentType } of an object, or null when there is none. */
    async metadata(bucket, object) {
      const res = await call(objectUrl(bucket, object) + '?fields=size,md5Hash,contentType,generation', {}, [404]);
      if (res.status === 404) { await res.arrayBuffer(); return null; }
      const j = await res.json();
      return { size: Number(j.size), md5Hash: j.md5Hash || '', contentType: j.contentType || '' };
    },
    /** The names of the objects whose names start with prefix. */
    async list(bucket, prefix) {
      const names = [];
      let pageToken = '';
      do {
        const res = await call(`${base.storage}/storage/v1/b/${enc(bucket)}/o?prefix=${enc(prefix)}&fields=nextPageToken,items(name)` +
          (pageToken ? '&pageToken=' + enc(pageToken) : ''));
        const j = await res.json();
        for (const o of j.items || []) names.push(o.name);
        pageToken = j.nextPageToken || '';
      } while (pageToken);
      return names;
    },
    async remove(bucket, object) {
      const res = await call(objectUrl(bucket, object), { method: 'DELETE' }, [404]);
      await res.arrayBuffer();
    },
    /** Bytes start..end (both included) of an object. */
    async readRange(bucket, object, start, end) {
      const res = await call(objectUrl(bucket, object) + '?alt=media', { headers: { Range: `bytes=${start}-${end}` } });
      return Buffer.from(await res.arrayBuffer());
    },
    /**
     * Starts a resumable upload of exactly size bytes to object, and returns its address: whoever has
     * it can upload that one file, without a key, for a week.
     */
    async startUpload(bucket, object, { size, contentType, metadata }) {
      const res = await call(`${base.storage}/upload/storage/v1/b/${enc(bucket)}/o?uploadType=resumable&name=${enc(object)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(size) },
        body: JSON.stringify({ contentType, metadata: metadata || {} }),
      });
      await res.arrayBuffer();
      const location = res.headers.get('location');
      if (!location) throw new Error('Cloud Storage gave no upload address');
      return location;
    },
  };

  const drive = {
    /** Starts a resumable upload of a new file to Drive; returns its upload address. */
    async startUpload({ name, parent, description, properties, size, contentType }) {
      const res = await call(`${base.drive}/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(size) },
        body: JSON.stringify({ name, parents: [parent], mimeType: contentType, description: description || '', properties: properties || {} }),
      });
      await res.arrayBuffer();
      const location = res.headers.get('location');
      if (!location) throw new Error('Drive gave no upload address');
      return location;
    },
    /** PUTs to an upload address (with our token). Returns the response, whatever its status. */
    async put(session, headers, body) {
      return fetchFn(session, { method: 'PUT', headers: Object.assign({ Authorization: 'Bearer ' + (await token()) }, headers), body });
    },
  };

  const sheets = {
    /** The values of a range, as displayed ([] when empty). */
    async values(spreadsheetId, range) {
      const res = await call(`${base.sheets}/v4/spreadsheets/${enc(spreadsheetId)}/values/${enc(range)}`);
      return (await res.json()).values || [];
    },
    /** A tab's rows, each { values: [{ formattedValue, note }] }: what is shown, with notes. */
    async grid(spreadsheetId, sheetName) {
      const range = `'${sheetName.replace(/'/g, "''")}'`;
      const res = await call(`${base.sheets}/v4/spreadsheets/${enc(spreadsheetId)}?ranges=${enc(range)}&includeGridData=true` +
        `&fields=${enc('sheets(data(rowData(values(formattedValue,note))))')}`);
      const j = await res.json();
      return (((j.sheets || [])[0] || {}).data || [])[0] ? j.sheets[0].data[0].rowData || [] : [];
    },
  };

  const run = {
    /** Starts an execution of a Cloud Run job with extra environment variables. */
    async startJob({ project, region, job, env }) {
      const res = await call(`${base.run}/v2/projects/${enc(project)}/locations/${enc(region)}/jobs/${enc(job)}:run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ overrides: { containerOverrides: [{ env: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })) }] } }),
      });
      await res.arrayBuffer();
    },
  };

  return { token, storage, drive, sheets, run };
}

module.exports = { googleApi, BASES };
