// A fake Google on this computer for the tests: the parts of Cloud Storage, Drive, Sheets and Cloud
// Run that google.js uses, with the behaviour that matters (generation preconditions, resumable uploads
// that only make an object once complete, 308 with Range).
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');

// drivePuts(n): what the nth PUT to a Drive upload answers instead (e.g. 503), or nothing to answer normally.
// inboxGrid: Video Inbox as rows of [{ formattedValue, note }] (changeable: fake.inboxGrid = …).
// sheetRows: what any values range gives (the master schedule's Program tab), but Video Profiles'
// ranges, which give profileRows, and the Delivery Log's, which give logRows (changeable:
// fake.logRows = …; null: no such tab, as Sheets answers then).
function fakeGoogle({ sheetRows = [], profileRows = [], logRows = null, onJob = () => {}, drivePuts = () => null, inboxGrid = [] } = {}) {
  const state = { inboxGrid, logRows };
  let drivePutCount = 0;
  const objects = new Map();   // "bucket/object" -> { data, generation, contentType }
  const driveFiles = new Map(); // id -> { name, parents, description, properties, mimeType, data }
  const sessions = new Map();  // token -> { kind, size, received: Buffer[], length, done, meta }
  const jobs = [];
  let generation = 1;
  let base = '';
  const md5 = (b) => crypto.createHash('md5').update(b).digest('base64');

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, Object.assign(body !== undefined ? { 'Content-Type': 'application/json' } : {}, headers));
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const read = async (req) => { const p = []; for await (const c of req) p.push(c); return Buffer.concat(p); };

  /** A resumable session's PUT, as Cloud Storage and Drive answer it. finish(data) makes the result. */
  async function sessionPut(req, res, s, finish) {
    const body = await read(req);
    const range = req.headers['content-range'] || '';
    const status = () => (s.length ? { Range: `bytes=0-${s.length - 1}` } : {});
    if (s.done) return send(res, 200, s.result);
    if (/^bytes \*\/\d+$/.test(range)) return send(res, 308, undefined, status());
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    if (m && Number(m[3]) !== s.size) return send(res, 400, { error: 'size differs from the one announced' });
    if (start !== s.length) return send(res, 400, { error: `expected bytes from ${s.length}` });
    s.received.push(body);
    s.length += body.length;
    if (s.length > s.size) return send(res, 400, { error: 'more bytes than announced' });
    if (s.length < s.size) return send(res, 308, undefined, status());
    s.done = true;
    s.result = finish(Buffer.concat(s.received));
    return send(res, 200, s.result);
  }

  async function handle(req, res) {
    const url = new URL(req.url, base);
    const p = url.pathname;
    let m;
    // Upload sessions: no key needed, as for a supplier.
    if ((m = /^\/session\/([0-9a-f]+)$/.exec(p)) && req.method === 'PUT') {
      const s = sessions.get(m[1]);
      if (!s) return send(res, 404, { error: 'no such session' });
      if (s.drive) {
        const instead = drivePuts(++drivePutCount);
        if (instead) { await read(req); return send(res, instead, { error: 'fake failure' }); }
      }
      return sessionPut(req, res, s, s.finish);
    }
    if (req.headers.authorization !== 'Bearer token') return send(res, 401, { error: 'no token' });

    if ((m = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(p)) && req.method === 'GET') {
      const prefix = decodeURIComponent(m[1]) + '/' + (url.searchParams.get('prefix') || '');
      const items = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(m[1].length + 1) }));
      return send(res, 200, { items });
    }
    if ((m = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(p))) {
      const key = decodeURIComponent(m[1]) + '/' + decodeURIComponent(m[2]);
      const o = objects.get(key);
      if (req.method === 'DELETE') { objects.delete(key); return o ? send(res, 204) : send(res, 404, { error: 'none' }); }
      if (!o) return send(res, 404, { error: 'none' });
      if (url.searchParams.get('alt') === 'media') {
        const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        const data = r ? o.data.subarray(Number(r[1]), Number(r[2]) + 1) : o.data;
        res.writeHead(r ? 206 : 200, { 'x-goog-generation': String(o.generation), 'Content-Type': o.contentType });
        return res.end(data);
      }
      return send(res, 200, { size: String(o.data.length), md5Hash: md5(o.data), contentType: o.contentType, generation: String(o.generation) });
    }
    if ((m = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(p)) && req.method === 'POST') {
      const key = decodeURIComponent(m[1]) + '/' + url.searchParams.get('name');
      if (url.searchParams.get('uploadType') === 'media') {
        const want = url.searchParams.get('ifGenerationMatch');
        const o = objects.get(key);
        if (want !== null && (want === '0' ? !!o : !o || String(o.generation) !== want)) {
          await read(req);
          return send(res, 412, { error: 'conditionNotMet' });
        }
        const data = await read(req);
        const g = generation++;
        objects.set(key, { data, generation: g, contentType: req.headers['content-type'] });
        return send(res, 200, { generation: String(g) });
      }
      const meta = JSON.parse((await read(req)).toString());
      const token = crypto.randomBytes(8).toString('hex');
      sessions.set(token, { size: Number(req.headers['x-upload-content-length']), received: [], length: 0, done: false,
        finish: (data) => { const g = generation++; objects.set(key, { data, generation: g, contentType: meta.contentType }); return { name: key, size: String(data.length), md5Hash: md5(data) }; } });
      return send(res, 200, {}, { Location: `${base}/session/${token}` });
    }
    if (p === '/upload/drive/v3/files' && req.method === 'POST') {
      const meta = JSON.parse((await read(req)).toString());
      const token = crypto.randomBytes(8).toString('hex');
      sessions.set(token, { drive: true, size: Number(req.headers['x-upload-content-length']), received: [], length: 0, done: false,
        finish: (data) => {
          const id = 'drv_' + crypto.randomBytes(6).toString('hex');
          driveFiles.set(id, Object.assign({}, meta, { data }));
          return { id, name: meta.name };
        } });
      return send(res, 200, {}, { Location: `${base}/session/${token}` });
    }
    if (/^\/v4\/spreadsheets\/[^/]+$/.exec(p) && url.searchParams.get('includeGridData') === 'true') {
      return send(res, 200, { sheets: [{ data: [{ rowData: state.inboxGrid.map((values) => ({ values })) }] }] });
    }
    if ((m = /^\/v4\/spreadsheets\/[^/]+\/values\/(.+)$/.exec(p))) {
      const range = decodeURIComponent(m[1]);
      if (/Delivery Log/.test(range)) {
        if (!state.logRows) return send(res, 400, { error: { code: 400, message: `Unable to parse range: ${range}` } });
        return send(res, 200, { range, values: state.logRows });
      }
      return send(res, 200, { range, values: /Video Profiles/.test(range) ? profileRows : sheetRows });
    }
    if ((m = /^\/v2\/projects\/[^/]+\/locations\/[^/]+\/jobs\/([^/:]+):run$/.exec(p)) && req.method === 'POST') {
      const body = JSON.parse((await read(req)).toString());
      const env = {};
      for (const e of body.overrides.containerOverrides[0].env) env[e.name] = e.value;
      jobs.push({ job: m[1], env });
      send(res, 200, { name: 'operations/1' });
      setImmediate(() => onJob(env));
      return;
    }
    return send(res, 404, { error: `fake Google has no ${req.method} ${p}` });
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((e) => send(res, 500, { error: e.message })); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      base, objects, driveFiles, jobs,
      set inboxGrid(g) { state.inboxGrid = g; },
      set logRows(r) { state.logRows = r; },
      bases: { storage: base, drive: base, sheets: base, run: base },
      close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
    });
  }));
}

module.exports = { fakeGoogle };
