// The upload client against the mock receiver: both follow docs/ingest-api/supplier-guide.md.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { deliveryApi, uploadFile, md5File, follow, checkMetadata, ApiError, QUANTUM } = require('../src/client');
const { receiver, KEY } = require('../mock-receiver');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-client-'));
const META = { title: 'Morgondagens Stjärnor 2026', sport: 'fotboll', league: 'fotbollsettan', rights: {} };

function clip(dir, bytes) {
  const p = path.join(dir, 'clip.mp4');
  fs.writeFileSync(p, crypto.randomBytes(bytes));
  return p;
}

async function setup(t, options = {}) {
  const dir = tmp();
  const r = await receiver(Object.assign({ port: 0, dir: path.join(dir, 'inbox'), stepMs: 10, log: () => {} }, options));
  t.after(async () => { await r.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, r, api: deliveryApi({ api: r.url, key: KEY }) };
}

test('md5File gives the same answer as openssl md5 -binary | base64', async () => {
  const dir = tmp();
  const p = clip(dir, 3 * 1024 * 1024 + 17);
  const expected = crypto.createHash('md5').update(fs.readFileSync(p)).digest('base64');
  assert.equal(await md5File(p), expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('checkMetadata catches what the guide refuses, before anything is sent', () => {
  assert.deepEqual(checkMetadata(META), []);
  assert.deepEqual(checkMetadata({ title: 'x', sport: 'y' }), ['rights is required ({} means all rights)']);
  const bad = checkMetadata({ title: 'å'.repeat(51), sport: '', rights: { territories: ['se'], platforms: ['tv'], from: '2027-01-01', to: '2026-01-01' } });
  assert.deepEqual(bad, ['sport is required', 'title is longer than 100 bytes (å, ä, ö count twice)',
    'territory "se" is not a two-letter country code', 'platform "tv" is not linear, streaming or social',
    'rights.to is before rights.from']);
});

test('a whole delivery: sports, announce, chunked upload, follow to checked', async (t) => {
  const { dir, r, api } = await setup(t);
  const sports = await api.sports();
  assert.ok(sports.some((s) => s.name === 'Fotboll'));
  const p = clip(dir, 3 * QUANTUM + 1000);
  const md5 = await md5File(p);
  const { created, delivery } = await api.announce({ externalId: 'T-1', filename: 'clip.mp4', size: fs.statSync(p).size, md5, metadata: META });
  assert.equal(created, true);
  assert.equal(delivery.status, 'awaiting_upload');
  assert.deepEqual([delivery.metadata.sport, delivery.metadata.league], ['Fotboll', 'Fotbollsettan']); // matched, as listed
  const seen = [];
  await uploadFile(delivery.uploadUrl, p, { chunk: QUANTUM, onProgress: (n) => seen.push(n) });
  assert.deepEqual(seen, [QUANTUM, 2 * QUANTUM, 3 * QUANTUM, 3 * QUANTUM + 1000]);
  const statuses = [];
  const end = await follow(api, delivery.id, { intervalMs: 5, onChange: (d) => statuses.push(d.status) });
  assert.equal(end.status, 'checked');
  assert.equal(statuses.at(-1), 'checked');
  assert.equal(end.uploadUrl, undefined);
  assert.equal(end.technical.accepted, false); // random bytes: no video
  assert.deepEqual(fs.readFileSync(r.deliveries.get(delivery.id)._file), fs.readFileSync(p));
  assert.deepEqual(await api.find('T-1'), end);
});

test('a dropped connection is resumed from what arrived', async (t) => {
  const { dir, r, api } = await setup(t, { dropEvery: 2 });
  const p = clip(dir, 6 * QUANTUM + 5);
  const { delivery } = await api.announce({ externalId: 'T-2', filename: 'clip.mp4', size: fs.statSync(p).size, md5: await md5File(p), metadata: META });
  const retries = [];
  await uploadFile(delivery.uploadUrl, p, { chunk: 2 * QUANTUM, onRetry: (e, n) => retries.push(n) });
  assert.ok(retries.length >= 1, 'the mock dropped at least one request');
  const end = await follow(api, delivery.id, { intervalMs: 5 });
  assert.equal(end.status, 'checked', end.error);
  assert.deepEqual(fs.readFileSync(r.deliveries.get(delivery.id)._file), fs.readFileSync(p));
});

test('announcing the same externalId again gives the same delivery (200), not a new one', async (t) => {
  const { api } = await setup(t);
  const body = { externalId: 'T-3', filename: 'clip.mp4', size: 10, metadata: META };
  const a = await api.announce(body);
  const b = await api.announce(body);
  assert.deepEqual([a.created, b.created, b.delivery.id], [true, false, a.delivery.id]);
});

test('a file whose MD5 does not match ends as failed', async (t) => {
  const { dir, api } = await setup(t);
  const p = clip(dir, 1000);
  const { delivery } = await api.announce({ externalId: 'T-4', filename: 'clip.mp4', size: 1000, md5: 'AAAAAAAAAAAAAAAAAAAAAA==', metadata: META });
  await uploadFile(delivery.uploadUrl, p);
  const end = await follow(api, delivery.id, { intervalMs: 5 });
  assert.deepEqual([end.status, end.error], ['failed', "The file's MD5 does not match the one announced."]);
});

test('refusals come back with the errors listed, and unmatched values as notes', async (t) => {
  const { api } = await setup(t);
  await assert.rejects(api.announce({ externalId: 'T-5', filename: 'clip.mp4', size: 10, metadata: { title: 'x' } }),
    (e) => e instanceof ApiError && e.status === 400 && e.errors.includes('metadata.rights is required'));
  await assert.rejects(api.announce({ externalId: 'T-6', filename: 'clip.mxf', size: 10, metadata: META }), (e) => e.status === 415);
  await assert.rejects(api.announce({ externalId: 'T-7', filename: 'clip.mp4', size: 16 * 1024 ** 3, metadata: META }), (e) => e.status === 413);
  await assert.rejects(deliveryApi({ api: 'http://localhost:1', key: 'x', fetch: async () => new Response('{"errors":["no key"]}', { status: 401 }) }).sports(),
    (e) => e.status === 401);
  const { delivery } = await api.announce({ externalId: 'T-8', filename: 'clip.mp4', size: 10, metadata: Object.assign({}, META, { league: 'Ftbollsettan' }) });
  assert.deepEqual(delivery.notes, ['League "Ftbollsettan" is not in our list for Fotboll']);
});

test('the command line uploads a file given --metadata, without questions', async (t) => {
  const secret = 'k-' + crypto.randomBytes(8).toString('hex');
  const { dir, r } = await setup(t, { key: secret });
  const p = clip(dir, 2000);
  const meta = path.join(dir, 'meta.json');
  fs.writeFileSync(meta, JSON.stringify(META));
  const script = path.join(__dirname, '..', 'upload.js');
  const out = await new Promise((resolve, reject) => {
    require('node:child_process').execFile(process.execPath, [script, p, '--metadata', meta, '--external-id', 'CLI-1'], {
      env: Object.assign({}, process.env, { SESPORT_INGEST_API: r.url, SESPORT_INGEST_KEY: secret, HOME: dir }),
    }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
  });
  assert.match(out, /Announced: dlv_\w+ \(CLI-1\)/);
  assert.match(out, /checked/);
  assert.ok(!out.includes(secret), 'the key is not printed');
  assert.doesNotMatch(out, /\/upload\/[0-9a-f]{24}/, 'the upload address is not printed');
});
