#!/usr/bin/env node
// A stand-in for the delivery API, as docs/ingest-api/supplier-guide.md describes it, so the upload
// client can be tried before the real receiver exists. Everything is kept in memory, and the
// "inbox" is a folder on this computer.
//
//   node tools/ingest-client/mock-receiver.js [--port 8787] [--dir /tmp/mock-inbox] [--drop-every N]
//
// Then, in another terminal:
//   SESPORT_INGEST_API=http://localhost:8787 SESPORT_INGEST_KEY=test node tools/ingest-client/upload.js
//
// The key is "test". --drop-every N cuts the connection in the middle of every Nth upload request,
// to see the client resume. After an upload, the delivery goes received → in_inbox → checked a few
// seconds apart. The verdict is made up: ffprobe (when installed) supplies the probe, and the clip is
// accepted when it has one of INTENTIONS and is 1920×1080 at 50 fps.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const KEY = 'test';
const SPORTS = [
  { name: 'Fotboll', leagues: ['Fotbollsettan', 'Elitettan', 'Allsvenskan'] },
  { name: 'Handboll', leagues: ['Handbollsligan', 'SHE'] },
  { name: 'Trav', leagues: ['Elitloppet', 'V75'] },
];
const INTENTIONS = ['Graphics with alpha', 'Titles, Bumpers, Promos, Commercials', 'Editorial stories'];
const LIMIT = 15 * 1024 ** 3;
const TYPES = ['.mp4', '.mov'];

function probe(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], (err, out) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(out);
        const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
        const a = (j.streams || []).filter((s) => s.codec_type === 'audio');
        const [n, d] = String(v.avg_frame_rate || '0/1').split('/').map(Number);
        const secs = Math.round(Number(j.format && j.format.duration) || 0);
        const hms = `${Math.floor(secs / 3600)}:${String(Math.floor(secs / 60) % 60).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
        resolve({
          duration: hms, container: path.extname(file).slice(1), codec: v.codec_name === 'h264' ? 'H.264 ' + (v.profile || '') : v.codec_name === 'hevc' ? 'H.265 ' + (v.profile || '') : v.codec_name,
          width: v.width, height: v.height, frameRate: d ? Math.round((n / d) * 1000) / 1000 : 0,
          scan: v.field_order && v.field_order !== 'progressive' ? 'interlaced' : 'progressive',
          mbit: Math.round((Number(j.format && j.format.bit_rate) || 0) / 1e5) / 10,
          bitDepth: Number(v.bits_per_raw_sample) || (/10/.test(v.pix_fmt || '') ? 10 : 8),
          audio: a.length ? `${a.reduce((n2, s) => n2 + (s.channels || 0), 0)} ch` : 'none',
        });
      } catch (e) { resolve(null); }
    });
  });
}

function receiver({ key = KEY, port = 8787, dir = path.join(os.tmpdir(), 'mock-inbox'), dropEvery = 0, stepMs = 2000, log = console.log } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const deliveries = new Map(); // id -> delivery (what the API shows)
  const uploads = new Map();    // upload token -> { id, file, size, received }
  let putCount = 0;
  let base = '';

  const now = () => new Date().toISOString();
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers));
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const parts = [];
    req.on('data', (c) => parts.push(c)).on('end', () => resolve(Buffer.concat(parts))).on('error', reject);
  });
  const visible = (d) => {
    const out = Object.assign({}, d);
    delete out._md5; delete out._size; delete out._file; delete out._callback;
    if (out.status !== 'awaiting_upload') { delete out.uploadUrl; delete out.uploadExpires; }
    return out;
  };

  function validate(b) {
    const errors = [];
    const m = (b && b.metadata) || {};
    if (!b || typeof b !== 'object') return ['the body is not a JSON object'];
    if (!b.externalId) errors.push('externalId is required');
    if (!b.filename) errors.push('filename is required');
    if (!Number.isInteger(b.size) || b.size < 1) errors.push('size is required (bytes, at least 1)');
    if (!m.title) errors.push('metadata.title is required');
    if (!m.sport) errors.push('metadata.sport is required');
    if (!m.rights || typeof m.rights !== 'object') errors.push('metadata.rights is required');
    for (const f of ['title', 'sport', 'league', 'editor']) {
      if (m[f] && Buffer.byteLength(String(m[f])) > 100) errors.push(`metadata.${f} is too long`);
    }
    const r = m.rights || {};
    if (r.from && r.to && r.to < r.from) errors.push('metadata.rights.to is before metadata.rights.from');
    return errors;
  }

  function notes(m) {
    const out = [];
    const sport = SPORTS.find((s) => s.name.toLowerCase() === String(m.sport || '').toLowerCase());
    if (!sport) out.push(`Sport "${m.sport}" is not in our list`);
    else {
      m.sport = sport.name;
      if (m.league) {
        const league = sport.leagues.find((l) => l.toLowerCase() === String(m.league).toLowerCase());
        if (league) m.league = league;
        else out.push(`League "${m.league}" is not in our list for ${sport.name}`);
      }
    }
    return out;
  }

  function newUpload(d) {
    const token = crypto.randomBytes(12).toString('hex');
    uploads.set(token, { id: d.id, file: d._file, size: d._size, received: 0 });
    fs.writeFileSync(d._file, '');
    d.uploadUrl = `${base}/upload/${token}`;
    d.uploadExpires = new Date(Date.now() + 7 * 86400000).toISOString();
  }

  function change(d, fields) {
    Object.assign(d, fields, { updated: now() });
    log(`  ${d.id} (${d.externalId}): ${d.status}${d.error ? ' – ' + d.error : ''}`);
  }

  async function finished(d) {
    const size = fs.statSync(d._file).size;
    const md5 = await new Promise((resolve, reject) => {
      const h = crypto.createHash('md5');
      fs.createReadStream(d._file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('base64')));
    });
    if (size !== d._size) return change(d, { status: 'failed', error: `The file is ${size} bytes, not ${d._size} as announced.` });
    if (d._md5 && md5 !== d._md5) return change(d, { status: 'failed', error: "The file's MD5 does not match the one announced." });
    change(d, { status: 'received', received: now() });
    await new Promise((r) => setTimeout(r, stepMs));
    change(d, { status: 'in_inbox' });
    await new Promise((r) => setTimeout(r, stepMs));
    const p = (await probe(d._file)) || {};
    const reasons = [];
    const intention = INTENTIONS.find((x) => x.toLowerCase() === String(d.metadata.intention || '').toLowerCase()) || '';
    if (!intention) reasons.push('Missing valid intention');
    if (p.frameRate !== 50) reasons.push('Frame rate should be 50');
    if (p.width !== 1920 || p.height !== 1080) reasons.push('Size should be 1920×1080');
    change(d, { status: 'checked', technical: { accepted: !reasons.length, intention: intention || d.metadata.intention || '', reasons, probe: p } });
  }

  async function handle(req, res) {
    const url = new URL(req.url, base);
    // The upload address: no key, as the guide says.
    const up = /^\/upload\/([0-9a-f]+)$/.exec(url.pathname);
    if (up) {
      const u = uploads.get(up[1]);
      if (!u || req.method !== 'PUT') return send(res, 404, { errors: ['no such upload'] });
      const d = deliveries.get(u.id);
      const range = req.headers['content-range'] || '';
      if (/^bytes \*\/\d+$/.test(range)) {
        await readBody(req);
        if (u.received === u.size) return send(res, 200, {});
        return send(res, 308, undefined, u.received ? { Range: `bytes=0-${u.received - 1}` } : {});
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (!m && req.headers['content-range'] !== undefined) return send(res, 400, { errors: ['Content-Range is not valid'] });
      const start = m ? Number(m[1]) : 0;
      const total = m ? Number(m[3]) : u.size;
      if (total !== u.size) return send(res, 400, { errors: [`the size is ${u.size}, not ${total}`] });
      if (start > u.received) return send(res, 400, { errors: [`expected bytes from ${u.received}`] });
      putCount++;
      const drop = dropEvery && putCount % dropEvery === 0;
      const length = Number(req.headers['content-length'] || 0);
      let got = 0;
      let cut = false;
      const out = fs.openSync(u.file, 'r+');
      let pos = start;
      await new Promise((resolve) => {
        req.on('data', (c) => {
          if (cut) return;
          fs.writeSync(out, c, 0, c.length, pos);
          pos += c.length; got += c.length;
          // Cut the connection halfway through this request.
          if (drop && got >= length / 2) {
            cut = true;
            log(`  (dropping the connection after ${got} of ${length} bytes, as asked)`);
            req.socket.destroy();
            resolve();
          }
        });
        req.on('end', resolve);
        req.on('close', resolve);
      });
      fs.closeSync(out);
      // Like Cloud Storage, keep whole 256 KiB pieces of a cut request only.
      const kept = drop ? start + Math.floor(got / 262144) * 262144 : pos;
      u.received = Math.max(u.received, Math.min(kept, u.size));
      fs.truncateSync(u.file, u.received);
      if (drop) return;
      if (u.received >= u.size) {
        send(res, 200, {});
        if (d.status === 'awaiting_upload') finished(d).catch((e) => change(d, { status: 'failed', error: e.message }));
        return;
      }
      return send(res, 308, undefined, { Range: `bytes=0-${u.received - 1}` });
    }

    if (req.headers.authorization !== 'Bearer ' + key) return send(res, 401, { errors: ['no key, or a key that is not valid'] });
    if (req.method === 'GET' && url.pathname === '/v1/sports') return send(res, 200, { sports: SPORTS });
    if (req.method === 'GET' && url.pathname === '/v1/intentions') return send(res, 200, { intentions: INTENTIONS });
    if (req.method === 'POST' && url.pathname === '/v1/deliveries') {
      let b;
      try { b = JSON.parse((await readBody(req)).toString() || 'null'); } catch (e) { return send(res, 400, { errors: ['the body is not JSON'] }); }
      const errors = validate(b);
      if (errors.length) return send(res, 400, { errors });
      if (b.size > LIMIT) return send(res, 413, { errors: ['the file is larger than your limit (15 GB)'] });
      if (!TYPES.includes(path.extname(b.filename).toLowerCase())) return send(res, 415, { errors: ['a file type you may not send'] });
      const known = [...deliveries.values()].find((d) => d.externalId === b.externalId);
      if (known) {
        if (known.status === 'awaiting_upload' && Date.parse(known.uploadExpires) < Date.now()) newUpload(known);
        log(`POST again: ${known.id} (${known.externalId})`);
        return send(res, 200, visible(known));
      }
      const id = 'dlv_' + crypto.randomBytes(5).toString('hex');
      const d = {
        id, externalId: b.externalId, status: 'awaiting_upload', created: now(), updated: now(),
        metadata: b.metadata, notes: [], review: { state: 'pending' },
        _md5: b.md5 || '', _size: b.size, _file: path.join(dir, `${id}-${path.basename(b.filename)}`), _callback: b.callbackUrl,
      };
      d.notes = notes(d.metadata);
      newUpload(d);
      deliveries.set(id, d);
      log(`POST: ${id} (${b.externalId}) "${b.metadata.title}", ${b.size} bytes${b.md5 ? '' : ', no md5'}`);
      return send(res, 201, visible(d));
    }
    const one = /^\/v1\/deliveries\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && one) {
      const d = deliveries.get(decodeURIComponent(one[1]));
      return d ? send(res, 200, visible(d)) : send(res, 404, { errors: ['no such delivery of yours'] });
    }
    if (req.method === 'GET' && url.pathname === '/v1/deliveries') {
      const d = [...deliveries.values()].find((x) => x.externalId === url.searchParams.get('externalId'));
      return d ? send(res, 200, visible(d)) : send(res, 404, { errors: ['no such delivery of yours'] });
    }
    return send(res, 404, { errors: ['no such address'] });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { if (!res.headersSent) send(res, 500, { errors: [e.message] }); });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      base = `http://localhost:${server.address().port}`;
      resolve({ url: base, dir, deliveries, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
    });
  });
}

if (require.main === module) {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
  receiver({ port: Number(arg('--port', 8787)), dir: arg('--dir', path.join(os.tmpdir(), 'mock-inbox')), dropEvery: Number(arg('--drop-every', 0)) })
    .then((r) => console.log(`Mock receiver on ${r.url} (key "${KEY}"); files go to ${r.dir}. Ctrl+C stops it.`));
}

module.exports = { receiver, KEY };
