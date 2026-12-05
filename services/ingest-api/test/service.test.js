// The receiver end to end, against a fake Google, with the supplier's side played by the upload client
// written from the guide alone (tools/ingest-client). Then its parts one by one.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeGoogle } = require('./fakeGoogle');
const { googleApi } = require('../src/google');
const { deliveryStore } = require('../src/deliveries');
const { deliveryService, UPLOAD_LIFETIME_MS } = require('../src/server');
const { copyDelivery, driveProperties } = require('../src/copy');
const { checkNewDelivery, matchSport, sportsFromRows } = require('../src/validate');
const { loadSuppliers, supplierFor, sha256 } = require('../src/suppliers');
const { pushVerifier } = require('../src/pushAuth');
const client = require('../../../tools/ingest-client/src/client');

const KEY = 'sk_sportway-test-key';
const OTHER_KEY = 'sk_other-supplier-key';
const SUPPLIERS = loadSuppliers(JSON.stringify({ suppliers: [
  { name: 'Sportway', keySha256: sha256(KEY).toString('hex') },
  { name: 'Other', keySha256: sha256(OTHER_KEY).toString('hex'), maxBytes: 1000 },
] }));
const ROWS = [['Fotboll', 'Fotbollsettan'], ['Fotboll', 'Elitettan'], ['fotboll', 'Elitettan'], ['Handboll', 'SHE'], ['', 'x']];
const PROFILE_ROWS = [['Graphics with alpha'], ['Editorial stories'], [''], ['editorial stories']];
const META = { title: 'Morgondagens Stjärnor 2026', sport: 'fotboll', league: 'elitettan', intention: 'EDITORIAL STORIES', editor: 'Emil Persson',
  description: 'Hela matchen.', rights: { territories: ['SE', 'NO'], platforms: ['linear'], from: '2026-12-05', to: '2027-05-31' } };
const CFG = { bucket: 'ingest-test', project: 'p', region: 'europe-north1', copyJob: 'ingest-copy', spreadsheetId: 'MS', sportsRange: 'Program!A2:B', inboxFolderId: 'INBOX',
  inboxSpreadsheetId: 'AM' };

async function setup(t, { pushOk = false, clock, drivePuts } = {}) {
  let store;
  let api;
  const copies = [];
  const g = await fakeGoogle({ sheetRows: ROWS, profileRows: PROFILE_ROWS, drivePuts, onJob: (env) => copies.push(copyDelivery(api, store, CFG, env.DELIVERY_ID, { log: () => {}, chunk: 256 * 1024 }).catch(() => {})) });
  api = googleApi({ token: async () => 'token', bases: g.bases });
  store = deliveryStore(api.storage, CFG.bucket);
  const service = deliveryService({ api, store, cfg: CFG, suppliers: SUPPLIERS, verifyPush: async () => pushOk, log: () => {}, now: clock });
  const server = http.createServer((req, res) => service.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-api-'));
  t.after(async () => { await Promise.all(copies); server.closeAllConnections(); server.close(); await g.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { g, url, dir, store, service, copies, sportway: client.deliveryApi({ api: url, key: KEY }) };
}

function clip(dir, bytes) {
  const p = path.join(dir, 'Fotbollsettan_morgondagens_stjarnor.mp4');
  fs.writeFileSync(p, crypto.randomBytes(bytes));
  return p;
}

async function waitFor(api, id, status) {
  for (let i = 0; i < 200; i++) {
    const d = await api.get(id);
    if (d.status === status || d.status === 'failed') return d;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${id} never became ${status}`);
}

test('a delivery from the guide-written client ends in Inbox/Video, with its metadata on the file', async (t) => {
  const { g, dir, sportway, copies } = await setup(t);
  assert.deepEqual(await sportway.sports(), [
    { name: 'Fotboll', leagues: ['Fotbollsettan', 'Elitettan'] }, { name: 'Handboll', leagues: ['SHE'] }]);
  assert.deepEqual(await sportway.intentions(), ['Graphics with alpha', 'Editorial stories'], 'Video Profiles, column A');
  const file = clip(dir, 3 * 256 * 1024 + 123);
  const md5 = await client.md5File(file);
  const { created, delivery } = await sportway.announce({ externalId: 'SW-1', filename: path.basename(file), size: fs.statSync(file).size, md5, metadata: META });
  assert.equal(created, true);
  assert.equal(delivery.status, 'awaiting_upload');
  assert.deepEqual([delivery.metadata.sport, delivery.metadata.league, delivery.metadata.intention, delivery.notes],
    ['Fotboll', 'Elitettan', 'Editorial stories', []], 'spelled as listed');
  assert.equal(delivery.internal, undefined, 'internal fields are not shown');
  assert.match(delivery.uploadUrl, /\/session\//);

  await client.uploadFile(delivery.uploadUrl, file, { chunk: 256 * 1024 });
  const done = await waitFor(sportway, delivery.id, 'in_inbox');
  await Promise.all(copies);
  assert.equal(done.status, 'in_inbox', done.error);
  assert.ok(done.received);
  assert.equal(done.uploadUrl, undefined);

  const [f] = [...g.driveFiles.values()];
  assert.equal(f.name, 'Fotbollsettan_morgondagens_stjarnor.mp4');
  assert.deepEqual(f.parents, ['INBOX']);
  assert.equal(f.mimeType, 'video/mp4');
  assert.equal(f.description, 'Hela matchen.');
  assert.deepEqual(f.properties, {
    'sesport.delivery': delivery.id, 'sesport.supplier': 'Sportway', 'sesport.externalId': 'SW-1',
    'sesport.title': 'Morgondagens Stjärnor 2026', 'sesport.sport': 'Fotboll', 'sesport.league': 'Elitettan',
    'sesport.intention': 'Editorial stories', 'sesport.editor': 'Emil Persson', 'sesport.territories': 'SE,NO', 'sesport.platforms': 'linear',
    'sesport.rightsFrom': '2026-12-05', 'sesport.rightsTo': '2027-05-31' });
  assert.deepEqual(f.data, fs.readFileSync(file));
  assert.equal(g.objects.has(`${CFG.bucket}/uploads/${delivery.id}/${f.name}`), false, 'the upload is deleted from the bucket');
  assert.equal(g.jobs.length, 1, 'one copy job, however often the delivery was read');
  assert.deepEqual(await sportway.find('SW-1'), await sportway.get(delivery.id));
});

test('the copy resumes when Drive fails for a while, and a refusal ends as failed', async (t) => {
  const flaky = await setup(t, { drivePuts: (n) => (n === 2 || n === 3 ? 503 : null) });
  const file = clip(flaky.dir, 3 * 256 * 1024);
  const a = await flaky.sportway.announce({ externalId: 'SW-F1', filename: 'f.mp4', size: fs.statSync(file).size, metadata: META });
  await client.uploadFile(a.delivery.uploadUrl, file);
  const ok = await waitFor(flaky.sportway, a.delivery.id, 'in_inbox');
  assert.equal(ok.status, 'in_inbox', ok.error);
  assert.deepEqual([...flaky.g.driveFiles.values()][0].data, fs.readFileSync(file));

  const refusing = await setup(t, { drivePuts: () => 403 });
  const b = await refusing.sportway.announce({ externalId: 'SW-F2', filename: 'f.mp4', size: 1000, metadata: META });
  await client.uploadFile(b.delivery.uploadUrl, clip(refusing.dir, 1000));
  const failed = await waitFor(refusing.sportway, b.delivery.id, 'in_inbox');
  assert.deepEqual([failed.status, failed.error], ['failed', 'Copying the file into our inbox failed. Please tell us the delivery id.']);
  assert.match((await refusing.store.get(b.delivery.id)).internal.copyError, /403/);
});

test('the same externalId again gives the same delivery; other suppliers cannot see it', async (t) => {
  const { url, sportway } = await setup(t);
  const body = { externalId: 'SW-2', filename: 'a.mp4', size: 10, metadata: META };
  const a = await sportway.announce(body);
  const b = await sportway.announce(body);
  assert.deepEqual([a.created, b.created, b.delivery.id], [true, false, a.delivery.id]);
  const other = client.deliveryApi({ api: url, key: OTHER_KEY });
  await assert.rejects(other.get(a.delivery.id), (e) => e.status === 404);
  await assert.rejects(other.find('SW-2'), (e) => e.status === 404);
  // The other supplier's own SW-2 is its own.
  const own = await other.announce(Object.assign({}, body, { size: 5 }));
  assert.equal(own.created, true);
  assert.notEqual(own.delivery.id, a.delivery.id);
});

test('a file whose MD5 does not match fails, and is deleted from the bucket', async (t) => {
  const { g, dir, sportway } = await setup(t);
  const file = clip(dir, 1000);
  const { delivery } = await sportway.announce({ externalId: 'SW-3', filename: 'x.mp4', size: 1000, md5: 'AAAAAAAAAAAAAAAAAAAAAA==', metadata: META });
  await client.uploadFile(delivery.uploadUrl, file);
  const d = await waitFor(sportway, delivery.id, 'in_inbox');
  assert.deepEqual([d.status, d.error], ['failed', "The file's MD5 does not match the one announced."]);
  assert.equal(g.objects.has(`${CFG.bucket}/uploads/${delivery.id}/x.mp4`), false);
  assert.equal(g.jobs.length, 0);
});

test('an expired upload address fails, and announcing again gives a new one', async (t) => {
  let now = Date.parse('2026-12-05T10:00:00Z');
  const { dir, sportway } = await setup(t, { clock: () => new Date(now) });
  const body = { externalId: 'SW-4', filename: 'x.mp4', size: 1000, metadata: META };
  const { delivery } = await sportway.announce(body);
  assert.equal(delivery.uploadExpires, new Date(now + UPLOAD_LIFETIME_MS).toISOString());
  now += UPLOAD_LIFETIME_MS + 1000;
  const expired = await sportway.get(delivery.id);
  assert.equal(expired.status, 'failed');
  assert.match(expired.error, /expired/);
  const again = await sportway.announce(body);
  assert.deepEqual([again.created, again.delivery.id, again.delivery.status], [false, delivery.id, 'awaiting_upload']);
  assert.notEqual(again.delivery.uploadUrl, delivery.uploadUrl);
  await client.uploadFile(again.delivery.uploadUrl, clip(dir, 1000));
  assert.equal((await waitFor(sportway, delivery.id, 'in_inbox')).status, 'in_inbox');
});

test('Pub/Sub moves a delivery on without anyone reading it; a push without a valid token is refused', async (t) => {
  const { url, dir, sportway, store } = await setup(t, { pushOk: true });
  const file = clip(dir, 500);
  const { delivery } = await sportway.announce({ externalId: 'SW-5', filename: 'p.mov', size: 500, metadata: META });
  await client.uploadFile(delivery.uploadUrl, file);
  const push = (attributes) => fetch(url + '/internal/uploaded', { method: 'POST', headers: { Authorization: 'Bearer x.y.z' },
    body: JSON.stringify({ message: { attributes } }) });
  const res = await push({ eventType: 'OBJECT_FINALIZE', bucketId: CFG.bucket, objectId: `uploads/${delivery.id}/p.mov` });
  assert.equal(res.status, 204);
  assert.notEqual((await store.get(delivery.id)).status, 'awaiting_upload');
  const refused = await setup(t, { pushOk: false });
  assert.equal((await fetch(refused.url + '/internal/uploaded', { method: 'POST', body: '{}' })).status, 403);
});

test('refusals: no key, bad metadata, too large, wrong type, unknown sport, league and intention as notes', async (t) => {
  const { url, sportway } = await setup(t);
  await assert.rejects(client.deliveryApi({ api: url, key: 'wrong' }).sports(), (e) => e.status === 401);
  await assert.rejects(sportway.announce({ externalId: 'R', filename: 'a.mp4', size: 1, metadata: { title: 'x' } }),
    (e) => e.status === 400 && e.errors.includes('metadata.sport is required') && e.errors.includes('metadata.rights is required ({} means all rights)'));
  await assert.rejects(sportway.announce({ externalId: 'R', filename: 'a.mp4', size: 16 * 1024 ** 3, metadata: META }), (e) => e.status === 413);
  await assert.rejects(sportway.announce({ externalId: 'R', filename: 'a.mxf', size: 1, metadata: META }), (e) => e.status === 415);
  const { delivery } = await sportway.announce({ externalId: 'R2', filename: 'a.mp4', size: 1,
    metadata: Object.assign({}, META, { sport: 'Fotboll', league: 'Ftbollsettan', intention: 'Highlights' }) });
  assert.deepEqual(delivery.notes, ['League "Ftbollsettan" is not in our list for Fotboll',
    'Intention "Highlights" is not one of ours (GET /v1/intentions): the clip cannot be accepted until we set one']);
  const none = await sportway.announce({ externalId: 'R3', filename: 'a.mp4', size: 1, metadata: Object.assign({}, META, { intention: undefined }) });
  assert.deepEqual([none.delivery.metadata.intention, none.delivery.notes], [undefined, []], 'no intention: allowed, no note');
  const bad = await fetch(url + '/v1/deliveries', { method: 'POST', headers: { Authorization: 'Bearer ' + KEY }, body: '{not json' });
  assert.deepEqual([bad.status, await bad.json()], [400, { errors: ['the body is not valid JSON'] }]);
});

test('checkNewDelivery follows the OpenAPI rules', () => {
  const sw = SUPPLIERS[0];
  const ok = checkNewDelivery({ externalId: ' A ', filename: 'a.MOV', size: 5, md5: '1B2M2Y8AsgTpgAmY7PhCfg==', metadata: { title: 't', sport: 's', rights: {} } }, sw);
  assert.deepEqual(ok.delivery, { externalId: 'A', filename: 'a.MOV', size: 5, md5: '1B2M2Y8AsgTpgAmY7PhCfg==', callbackUrl: undefined,
    metadata: { title: 't', sport: 's', rights: {} } });
  const errors = (body) => checkNewDelivery(body, sw).errors;
  assert.deepEqual(errors([]), ['the body must be a JSON object']);
  assert.deepEqual(errors({ externalId: 'a', filename: 'x/y.mp4', size: 1.5, md5: 'abc', callbackUrl: 'http://x', metadata: {
    title: 'å'.repeat(51), sport: 'x', description: 'd'.repeat(2001),
    rights: { territories: ['se'], platforms: ['tv'], from: '2026-02-30', to: '2026-01-01' } } }), [
    'filename must be a plain file name (no folders)', 'size must be a whole number of bytes, at least 1',
    'md5 must be the base64 MD5 of the file (24 characters, ending in ==)', 'callbackUrl must be an https address',
    'metadata.title is too long (at most 100 bytes; å, ä, ö and other letters outside A–Z take two)',
    'metadata.description is too long (at most 2000 characters)',
    'metadata.rights.territories must be a list of two-letter country codes (ISO 3166, e.g. "SE")',
    'metadata.rights.platforms must be a list of linear, streaming, social', 'metadata.rights.from must be a date, YYYY-MM-DD']);
  assert.deepEqual(errors({ externalId: 'a', filename: 'a.mp4', size: 1, metadata: { title: 't', sport: 's', rights: { from: '2026-02-01', to: '2026-01-01' } } }),
    ['metadata.rights.to is before metadata.rights.from']);
  const many = Array.from({ length: 36 }, (_, i) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)));
  assert.deepEqual(errors({ externalId: 'a', filename: 'a.mp4', size: 1, metadata: { title: 't', sport: 's', rights: { territories: many } } }),
    ['metadata.rights.territories has too many countries (at most 35)']);
});

test('every Drive property fits in 124 bytes at the longest values allowed', () => {
  const d = { id: 'dlv_0123456789abcdef', externalId: 'x'.repeat(100), internal: { supplier: 'S'.repeat(40) },
    metadata: { title: 'ä'.repeat(50), sport: 'x'.repeat(100), league: 'x'.repeat(100), intention: 'x'.repeat(100), editor: 'x'.repeat(100),
      rights: { territories: Array(35).fill('SE'), platforms: ['linear', 'streaming', 'social'], from: '2026-01-01', to: '2027-01-01' } } };
  for (const [k, v] of Object.entries(driveProperties(d))) assert.ok(Buffer.byteLength(k + v) <= 124, `${k} is ${Buffer.byteLength(k + v)} bytes`);
});

test('sports from the Program tab, and matching ignores case', () => {
  const sports = sportsFromRows(ROWS);
  const m = { sport: 'HANDBOLL', league: 'she' };
  assert.deepEqual(matchSport(m, sports), []);
  assert.deepEqual(m, { sport: 'Handboll', league: 'SHE' });
  assert.deepEqual(matchSport({ sport: 'Curling' }, sports), ['Sport "Curling" is not in our list']);
});

test('keys: only the hash is kept, and a disabled supplier is refused', () => {
  const list = loadSuppliers(JSON.stringify({ suppliers: [{ name: 'Off', keySha256: sha256('k1').toString('hex'), enabled: false },
    { name: 'On', keySha256: sha256('k2').toString('hex') }] }));
  assert.equal(supplierFor(list, 'Bearer k1'), null);
  assert.equal(supplierFor(list, 'Bearer k2').name, 'On');
  assert.equal(supplierFor(list, 'k2'), null);
  assert.throws(() => loadSuppliers('{"suppliers":[{"name":"x","keySha256":"nothex"}]}'), /keySha256/);
});

test('a push token must be signed by Google for our subscription account and audience', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid: 'k1', alg: 'RS256' });
  const certs = async () => new Response(JSON.stringify({ keys: [jwk] }));
  const sign = (claims, kid = 'k1') => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = b({ alg: 'RS256', kid, typ: 'JWT' }) + '.' + b(claims);
    return 'Bearer ' + data + '.' + crypto.sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  };
  const t = Math.floor(Date.now() / 1000);
  const good = { iss: 'https://accounts.google.com', aud: 'https://ingest/internal/uploaded', email: 'push@p.iam.gserviceaccount.com', email_verified: true, exp: t + 600, iat: t };
  const verify = pushVerifier({ audience: good.aud, email: good.email, fetch: certs });
  assert.equal(await verify(sign(good)), true);
  assert.equal(await verify(sign(Object.assign({}, good, { aud: 'https://elsewhere' }))), false);
  assert.equal(await verify(sign(Object.assign({}, good, { email: 'someone@else.com' }))), false);
  assert.equal(await verify(sign(Object.assign({}, good, { exp: t - 1 }))), false);
  assert.equal(await verify(sign(good, 'unknown')), false);
  const forged = sign(good).split('.');
  forged[1] = Buffer.from(JSON.stringify(Object.assign({}, good, { email: 'x' }))).toString('base64url');
  assert.equal(await verify(forged.join('.')), false);
  assert.equal(await verify(undefined), false);
});
