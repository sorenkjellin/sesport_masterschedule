// Phase 3: the verdict from Video Inbox, the sweep, and callbacks.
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
const { deliveryService } = require('../src/server');
const { copyDelivery } = require('../src/copy');
const { verdictsFromGrid } = require('../src/verdict');
const { signBody, backoffMs } = require('../src/sweep');
const { reviewsFromLog } = require('../src/review');
const { loadSuppliers, sha256 } = require('../src/suppliers');
const client = require('../../../tools/ingest-client/src/client');

const KEY = 'sk_sportway-test-key';
const SECRET = 'callback-secret-callback-secret-0123';
const META = { title: 'T', sport: 'Fotboll', rights: {} };
const CFG = { bucket: 'b', project: 'p', region: 'r', copyJob: 'ingest-copy', spreadsheetId: 'MS', sportsRange: 'Program!A2:B',
  inboxFolderId: 'INBOX', inboxSpreadsheetId: 'AM', inboxSheet: 'Video Inbox' };
const HEADERS = ['Drive file ID', 'Name', 'Drive modified', 'Intention', 'Action', 'Size', 'Duration', 'Frame rate', 'Width', 'Height',
  'Codec', 'Mbit', 'Scan', 'Bit depth', 'Alpha', 'Audio', 'Probe status', 'Ready for edit'];

/** A Video Inbox row: values by header, notes by header. */
function row(values, notes = {}) {
  return HEADERS.map((h) => Object.assign({}, values[h] !== undefined ? { formattedValue: String(values[h]) } : {}, notes[h] ? { note: notes[h] } : {}));
}
const grid = (...rows) => [HEADERS.map((h) => ({ formattedValue: h })), ...rows];
const PROBED = { Name: 'clip.mp4', Intention: 'Editorial stories', Duration: '0:00:20', 'Frame rate': '23,976', Width: '1920', Height: '1080', Codec: 'H.264 Main',
  Mbit: '15,5', Scan: 'Progressive', 'Bit depth': '8', Alpha: 'No', Audio: 'stereo (2 ch)', 'Probe status': 'Probed 2026-12-05 10:00' };

test('the verdict is read as Video Inbox shows it', () => {
  const v = verdictsFromGrid(grid(
    row(Object.assign({ 'Drive file ID': 'ok' }, PROBED), { Name: 'Approved for: Editorial stories\n\nSupplier: Sportway\nTitle: T' }),
    row(Object.assign({ 'Drive file ID': 'no' }, PROBED), { 'Frame rate': 'Frame rate should be 50', Mbit: 'Max Mbit is 12\nFrame rate should be 50',
      Name: 'Supplier: Sportway\nTitle: T' }), // the metadata in the name's note is no reason
    row(Object.assign({ 'Drive file ID': 'noIntention' }, PROBED, { Intention: 'Highlights' }), { Intention: 'Missing valid intention' }),
    row(Object.assign({ 'Drive file ID': 'unvalidated' }, PROBED)),
    row({ 'Drive file ID': 'queued', Name: 'q.mp4', 'Probe status': 'Queued 2026-12-05 10:00' }),
    row({ 'Drive file ID': 'err', Name: 'e.mp4', 'Probe status': 'Error: ffprobe failed: moov atom not found' }),
    row({ 'Drive file ID': 'txt', Name: 'x.txt', 'Probe status': 'Not a video' }),
    row({}),
  ).map((values) => ({ values })));
  assert.deepEqual(v.get('ok').technical, { accepted: true, intention: 'Editorial stories', reasons: [], probe: {
    duration: '0:00:20', frameRate: 23.976, width: 1920, height: 1080, codec: 'H.264 Main', mbit: 15.5, scan: 'Progressive',
    bitDepth: 8, alpha: 'No', audio: 'stereo (2 ch)', container: 'mp4' } });
  assert.deepEqual(v.get('no').technical.reasons, ['Frame rate should be 50', 'Max Mbit is 12']);
  assert.deepEqual([v.get('noIntention').technical.accepted, v.get('noIntention').technical.intention, v.get('noIntention').technical.reasons],
    [false, 'Highlights', ['Missing valid intention']]);
  assert.equal(v.get('no').technical.accepted, false);
  assert.deepEqual([v.get('unvalidated'), v.get('queued')], [{ wait: true }, { wait: true }]);
  assert.deepEqual(v.get('err'), { failed: 'We could not analyse the file (ffprobe failed: moov atom not found).' });
  assert.deepEqual(v.get('txt'), { failed: 'The file is not a video we can read.' });
  assert.equal(v.size, 7);
});

async function setup(t, { callbackSecret = SECRET, answer = () => 200 } = {}) {
  let offset = 0; // the copy step stamps deliveries with the real clock: run with it, moved on by advance()
  const clock = () => new Date(Date.now() + offset);
  let store;
  let api;
  const copies = [];
  const g = await fakeGoogle({ onJob: (env) => copies.push(copyDelivery(api, store, CFG, env.DELIVERY_ID, { log: () => {} })) });
  api = googleApi({ token: async () => 'token', bases: g.bases });
  store = deliveryStore(api.storage, CFG.bucket);
  const suppliers = loadSuppliers(JSON.stringify({ suppliers: [Object.assign({ name: 'Sportway', keySha256: sha256(KEY).toString('hex') },
    callbackSecret ? { callbackSecret } : {})] }));
  const calls = [];
  const callbackFetch = async (url, init) => {
    calls.push({ url, body: init.body, signature: init.headers['X-Sesport-Signature'] });
    return new Response('', { status: answer(calls.length) });
  };
  const service = deliveryService({ api, store, cfg: CFG, suppliers, verifyPush: async (h) => h === 'Bearer scheduler', log: () => {}, now: clock, callbackFetch });
  const server = http.createServer((req, res) => service.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-sweep-'));
  t.after(async () => { await Promise.all(copies); server.closeAllConnections(); server.close(); await g.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sportway = client.deliveryApi({ api: url, key: KEY });
  const sweep = async () => (await fetch(url + '/internal/sweep', { method: 'POST', headers: { Authorization: 'Bearer scheduler' } })).json();

  /** Delivers a small clip and waits until it is in the inbox; returns { id, fileId }. */
  async function deliver(externalId, extra = {}) {
    const p = path.join(dir, externalId + '.mp4');
    fs.writeFileSync(p, crypto.randomBytes(1000));
    const { delivery } = await sportway.announce(Object.assign({ externalId, filename: 'clip.mp4', size: 1000, metadata: META }, extra));
    await client.uploadFile(delivery.uploadUrl, p);
    for (let i = 0; i < 100; i++) {
      await sportway.get(delivery.id);
      await Promise.all(copies);
      const d = await store.get(delivery.id);
      if (d.status === 'in_inbox') return { id: delivery.id, fileId: d.internal.driveFileId };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('not in the inbox');
  }
  return { g, store, sportway, sweep, deliver, calls, advance: (ms) => { offset += ms; }, clock, url };
}

test('the sweep moves a delivery to checked, follows a changed verdict, and closes it when the clip leaves the inbox', async (t) => {
  const { g, store, sportway, sweep, deliver } = await setup(t);
  const { id, fileId } = await deliver('SW-1');
  assert.ok(g.objects.has(`b/open/${id}`), 'open once in the inbox');

  // The watcher has not listed it yet: no row is not "left the inbox".
  assert.deepEqual([(await sweep()).left, (await sweep()).closed], [0, 0]);
  assert.equal((await store.get(id)).internal.leftInbox, undefined);
  assert.ok(g.objects.has(`b/open/${id}`));

  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED, { 'Probe status': 'Probing 2026-12-05 10:00' })));
  assert.equal((await sweep()).checked, 0);
  assert.equal((await sportway.get(id)).status, 'in_inbox', 'still waiting for the probe');

  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED), { 'Frame rate': 'Frame rate should be 50' }));
  assert.equal((await sweep()).checked, 1);
  let d = await sportway.get(id);
  assert.equal(d.status, 'checked');
  assert.deepEqual([d.technical.accepted, d.technical.reasons, d.technical.probe.frameRate], [false, ['Frame rate should be 50'], 23.976]);
  assert.equal((await sweep()).checked, 0, 'the same verdict is not written again');

  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED), { Name: 'Approved for: Editorial stories' }));
  await sweep();
  d = await sportway.get(id);
  assert.deepEqual([d.status, d.technical.accepted, d.technical.intention], ['checked', true, 'Editorial stories']);

  g.inboxGrid = grid();
  const left = await sweep();
  assert.deepEqual([left.left, left.closed], [1, 1]);
  assert.equal(g.objects.has(`b/open/${id}`), false);
  assert.ok((await store.get(id)).internal.leftInbox);
  assert.equal((await sportway.get(id)).technical.accepted, true, 'the last verdict stays');
});

test('a clip the probe cannot read ends as failed', async (t) => {
  const { g, sportway, sweep, deliver } = await setup(t);
  const { id, fileId } = await deliver('SW-2');
  g.inboxGrid = grid(row({ 'Drive file ID': fileId, Name: 'clip.mp4', 'Probe status': 'Error: ffprobe failed: invalid data' }));
  await sweep();
  const d = await sportway.get(id);
  assert.deepEqual([d.status, d.error], ['failed', 'We could not analyse the file (ffprobe failed: invalid data).']);
});

test('callbacks: every change is called back, signed; a failed one is retried with growing gaps', async (t) => {
  const { g, store, sweep, deliver, calls, advance } = await setup(t, { answer: (n) => (n === 3 ? 503 : 200) });
  const { id, fileId } = await deliver('SW-3', { callbackUrl: 'https://supplier.example/hook' });
  await sweep();
  assert.equal(calls.length, 1, 'one callback with the latest state, however many changes came before');
  const first = JSON.parse(calls[0].body);
  assert.deepEqual([first.id, first.status, first.internal], [id, 'in_inbox', undefined]);
  assert.equal(calls[0].url, 'https://supplier.example/hook');
  assert.equal(calls[0].signature, signBody(SECRET, calls[0].body));
  assert.equal(calls[0].signature, 'sha256=' + crypto.createHmac('sha256', SECRET).update(calls[0].body).digest('hex'), 'as the guide says');

  await sweep();
  assert.equal(calls.length, 1, 'nothing changed: no callback');
  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED), { Name: 'Approved for: Editorial stories' }));
  await sweep(); // checked, and called back
  assert.equal(JSON.parse(calls[1].body).status, 'checked');

  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED), { Width: 'Width should be 1280' }));
  await sweep(); // the third call answers 503
  assert.equal(calls.length, 3);
  let cb = (await store.get(id)).internal;
  assert.deepEqual([cb.callback.attempts, cb.callbackError], [1, 'answered 503']);
  await sweep();
  assert.equal(calls.length, 3, 'not again before the wait is over');
  advance(backoffMs(1) + 1000);
  await sweep();
  assert.equal(calls.length, 4);
  assert.equal(JSON.parse(calls[3].body).technical.accepted, false);
  cb = (await store.get(id)).internal;
  assert.equal(cb.callback, undefined);
  assert.equal(cb.callbackError, undefined);
});

test('callbacks are given up after 24 hours, and a supplier without a secret gets none', async (t) => {
  const failing = await setup(t, { answer: () => 500 });
  const a = await failing.deliver('SW-4', { callbackUrl: 'https://supplier.example/hook' });
  for (let i = 0; i < 40; i++) { await failing.sweep(); failing.advance(2 * 3600 * 1000); }
  const internal = (await failing.store.get(a.id)).internal;
  assert.ok(internal.callbackGaveUp);
  assert.equal(internal.callback, undefined);
  assert.ok(failing.calls.length >= 12 && failing.calls.length <= 16, `${failing.calls.length} attempts in a day`);

  const secretless = await setup(t, { callbackSecret: null });
  const b = await secretless.deliver('SW-5', { callbackUrl: 'https://supplier.example/hook' });
  await secretless.sweep();
  assert.equal(secretless.calls.length, 0);
  assert.equal((await secretless.store.get(b.id)).internal.callbackError, 'no callback secret');
});

test('the sweep only answers our scheduler', async (t) => {
  const { url } = await setup(t);
  assert.equal((await fetch(url + '/internal/sweep', { method: 'POST' })).status, 403);
  assert.equal((await fetch(url + '/internal/sweep', { method: 'POST', headers: { Authorization: 'Bearer someone' } })).status, 403);
});

test('backoff: 1, 2, 4 … minutes, at most 2 hours', () => {
  assert.deepEqual([1, 2, 3, 8, 20].map((n) => backoffMs(n) / 60000), [1, 2, 4, 120, 120]);
});

// --- Phase 4: review, from the Asset Manager's Delivery Log ------------------------------------------

const LOG_HEADERS = ['Time', 'Delivery', 'Drive file ID', 'Name', 'Role', 'Outcome', 'Folder', 'By'];
const logRow = (time, id, role, outcome) => [time, id, 'F', 'clip.mp4', role, outcome, outcome === 'accepted' ? 'Editorial' : '', 'a@b'];

test('review from the log: the original taken in, else a copy, else the original deleted; order does not matter', () => {
  const A = 'dlv_000000000000000a';
  const B = 'dlv_000000000000000b';
  const C = 'dlv_000000000000000c';
  const D = 'dlv_000000000000000d';
  const r = reviewsFromLog([LOG_HEADERS,
    logRow('2026-12-05T10:05:00Z', A, 'copy', 'accepted'),
    logRow('2026-12-05T10:01:00Z', A, 'original', 'accepted'), // the original wins over a copy
    logRow('2026-12-05T10:00:00Z', B, 'original', 'rejected'),
    logRow('2026-12-05T11:00:00Z', B, 'copy', 'accepted'), // taken in after the original was deleted
    logRow('2026-12-05T10:00:00Z', C, 'original', 'rejected'),
    logRow('2026-12-05T10:00:00Z', D, 'copy', 'rejected'), // only a copy deleted: nothing decided
    logRow('2026-12-05T10:00:00Z', 'not-a-delivery', 'original', 'accepted'),
  ]);
  assert.deepEqual(Object.fromEntries(r), {
    [A]: { state: 'accepted', updated: '2026-12-05T10:01:00Z' },
    [B]: { state: 'replaced', updated: '2026-12-05T11:00:00Z' },
    [C]: { state: 'rejected', updated: '2026-12-05T10:00:00Z' },
  });
  assert.equal(reviewsFromLog([]).size, 0);
});

test('the sweep applies the log\'s review once, and it is called back, also after the delivery was closed', async (t) => {
  const { g, store, sweep, deliver, calls, advance } = await setup(t);
  const { id, fileId } = await deliver('SW-6', { callbackUrl: 'https://supplier.example/hook' });
  g.inboxGrid = grid(row(Object.assign({ 'Drive file ID': fileId }, PROBED), { Name: 'Approved for: Editorial stories' }));
  await sweep();
  g.inboxGrid = grid(); // moved out of the inbox
  const left = await sweep();
  assert.equal(left.reviewed, 0, 'no Delivery Log tab yet: nothing, and no error');
  assert.equal(g.objects.has(`b/open/${id}`), false, 'closed');
  const before = calls.length;

  g.logRows = [LOG_HEADERS, logRow('2026-12-05T12:00:00Z', id, 'original', 'accepted')];
  advance(60000);
  const r = await sweep();
  assert.equal(r.reviewed, 1);
  const d = await store.get(id);
  assert.deepEqual(d.review, { state: 'accepted', updated: '2026-12-05T12:00:00Z' });
  assert.equal(calls.length, before + 1, 'called back');
  assert.deepEqual(JSON.parse(calls.at(-1).body).review, { state: 'accepted', updated: '2026-12-05T12:00:00Z' });
  assert.equal(g.objects.has(`b/open/${id}`), false, 'closed again once called back');
  assert.equal((await sweep()).reviewed, 0, 'applied once');
  assert.equal(calls.length, before + 1);
});
