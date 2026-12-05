// Unit tests for Video → Visa vald video (player.js). Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, scriptsIn, FakeSheet, fakeSpreadsheet, fakeFolder } = require('../../../tests/harness');

const FILES = ['lib/lib.js', ...scriptsIn('apps/video-assets/src')];
const PROPS = { DMC_GCP_PROJECT: 'sesport', PROXY_BUCKET: 'proxies-bucket', PROXY_KEY_ID: 'GOOG1EKEY', PROXY_KEY_SECRET: 'c2VjcmV0' };

// --- Signed links -----------------------------------------------------------------------------

test('V4 signing gives AWS\'s published example signature (the same scheme as Cloud Storage\'s)', () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const gas = load(FILES);
  const url = gas.signedUrlV4_({ algorithm: 'AWS4-HMAC-SHA256', keyPrefix: 'AWS4', request: 'aws4_request', region: 'us-east-1',
    service: 's3', paramPrefix: 'X-Amz-' }, {
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', keyId: 'AKIAIOSFODNN7EXAMPLE',
    secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', seconds: 86400, now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(url, 'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
    '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z' +
    '&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
    '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

test('a Cloud Storage link: path style, Google\'s names, and only the given time', () => {
  const gas = load(FILES, { properties: PROPS });
  const url = gas.signedStorageUrl_(gas.proxyConfig_(), 'GET', 'proxies/F-abc.mp4', 3600, new Date('2026-11-30T10:15:30.123Z'));
  assert.match(url, /^https:\/\/storage\.googleapis\.com\/proxies-bucket\/proxies\/F-abc\.mp4\?X-Goog-Algorithm=GOOG4-HMAC-SHA256&X-Goog-Credential=GOOG1EKEY%2F20261130%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261130T101530Z&X-Goog-Expires=3600&X-Goog-SignedHeaders=host&X-Goog-Signature=[0-9a-f]{64}$/);
  assert.ok(!url.includes(PROPS.PROXY_KEY_SECRET), 'never the secret');
});

// --- Picking the clip -------------------------------------------------------------------------

const VIDEO = { id: 'vid1', name: 'Mål.mov', mimeType: 'video/quicktime' };
const MXF = { id: 'mxf1', name: 'a.mxf', mimeType: 'application/mxf' };
const TEXT = { id: 'txt1', name: 'notes.txt', mimeType: 'text/plain' };

function project({ sheetName = 'Video Inbox', rows = [['vid1', 'Mål.mov', 'Graphics'], ['txt1', 'notes.txt'], ['gone', 'gone.mov'], ['', '']], props = PROPS,
  fetch, files = {}, runCode = 200, extraSheets = [] } = {}) {
  const sheet = new FakeSheet(sheetName, [['Drive file ID', 'Name', 'Intention'], ...rows]);
  const ss = fakeSpreadsheet([sheet, ...extraSheets]);
  const alerts = [];
  const dialogs = [];
  const started = [];
  const cache = {};
  const updates = [];
  const removed = [];
  const revisions = {};
  const ui = { ButtonSet: { OK: 'OK' }, alert: (title, text) => alerts.push({ title, text }),
    showModalDialog: (html, title) => dialogs.push({ html, title }) };
  const driveFiles = Object.assign({
    vid1: { id: 'vid1', name: 'Mål.mov', mimeType: 'video/quicktime', md5Checksum: '0123456789abcdef0123', size: '100' },
    mxf1: { id: 'mxf1', name: 'a.mxf', mimeType: 'application/mxf', size: '5', modifiedTime: '2026-11-30T10:00:00.000Z' },
    txt1: { id: 'txt1', name: 'notes.txt', mimeType: 'text/plain' },
  }, files);
  const gas = load(FILES, {
    properties: props,
    spreadsheet: ss,
    folders: { VID: fakeFolder({ id: 'VID', name: 'Video', files: [VIDEO, MXF, TEXT] }) },
    fetch: (url, options) => {
      if (url.endsWith(':run')) {
        started.push(JSON.parse(options.payload));
        return runCode === 200 ? { code: 200, body: { metadata: { name: 'executions/e1' } } } : { code: runCode, body: 'PERMISSION_DENIED' };
      }
      if (fetch) return fetch(url, options);
      return { code: 404, body: '<Error><Code>NoSuchKey</Code></Error>' };
    },
    globals: {
      SpreadsheetApp: { getActiveSpreadsheet: () => ss, getActive: () => ss, getUi: () => ui },
      Drive: {
        Files: {
          get: (id) => { if (!driveFiles[id]) throw new Error('File not found: ' + id); return driveFiles[id]; },
          update: (resource, id) => { updates.push({ id, properties: resource.properties }); return { id }; },
        },
        Revisions: {
          list: (id) => ({ revisions: (revisions[id] || []).map((r) => ({ id: r })) }),
          remove: (id, rev) => { removed.push(rev); revisions[id] = revisions[id].filter((r) => r !== rev); },
        },
      },
      CacheService: { getScriptCache: () => ({ get: (k) => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
      HtmlService: { createTemplateFromFile: (name) => ({ name, evaluate() { const t = this; return { setWidth() { return this; }, setHeight() { return this; }, template: t }; } }) },
    },
  });
  ss.getActiveSheet = () => sheet;
  return { gas, sheet, alerts, dialogs, started, cache, updates, removed, revisions };
}

test('outside Video Inbox (Video Assets too), or on a row that is no clip, the menu says to pick a clip in the inbox', () => {
  for (const sheetName of ['Video Profiles', 'Video Assets']) {
    const other = project({ sheetName });
    other.sheet.getActiveRange = () => other.sheet.getRange(2, 1);
    other.gas.showSelectedVideo();
    assert.deepEqual(other.alerts, [{ title: 'Visa video', text: 'Välj ett klipp i fliken Video Inbox.' }]);
    assert.equal(other.dialogs.length, 0);
  }

  const { gas, sheet } = project();
  const pick = (row) => gas.selectedVideo_(sheet, sheet.getRange(row, 1)).error;
  assert.equal(pick(1), 'Välj ett klipp i fliken Video Inbox.', 'the header row');
  assert.equal(pick(5), 'Välj ett klipp i fliken Video Inbox.', 'an empty row');
  assert.equal(pick(9), 'Välj ett klipp i fliken Video Inbox.', 'below the list');
  assert.equal(pick(3), '"notes.txt" är ingen video.');
  assert.equal(pick(4), '"gone.mov" finns inte längre i Drive. Uppdatera listan.');
});

test('a clip in Video Inbox opens the player with its ID and name', () => {
  {
    const { gas, sheet, alerts, dialogs } = project({ extraSheets: [new FakeSheet('Video Profiles', [['Profile', 'Codec'], ['Graphics', '']])] });
    sheet.getActiveRange = () => sheet.getRange(2, 3); // any cell on the row
    gas.showSelectedVideo();
    assert.deepEqual(alerts, []);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].title, 'Mål.mov');
    assert.equal(dialogs[0].html.template.name, 'playerDialog');
    assert.deepEqual(JSON.parse(dialogs[0].html.template.data), { id: 'vid1', name: 'Mål.mov' });
  }
});

test('a clip without an Intention that is a profile does not open: it says so', () => {
  const profiles = () => new FakeSheet('Video Profiles', [['Profile', 'Codec'], ['Graphics', 'ProRes*']]);
  for (const intention of ['', 'Highlights']) {
    const { gas, sheet, alerts, dialogs } = project({ rows: [['vid1', 'Mål.mov', intention]], extraSheets: [profiles()] });
    sheet.getActiveRange = () => sheet.getRange(2, 1);
    gas.showSelectedVideo();
    assert.deepEqual(alerts, [{ title: 'Visa video', text: 'Du kan inte ändra ett klipp som inte har en Intention' }]);
    assert.equal(dialogs.length, 0);
  }
  const ok = project({ rows: [['vid1', 'Mål.mov', 'graphics']], extraSheets: [profiles()] });
  ok.sheet.getActiveRange = () => ok.sheet.getRange(2, 1);
  ok.gas.showSelectedVideo();
  assert.equal(ok.dialogs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(ok.updates)), [{ id: 'vid1', properties: { 'sesport.intention': 'Graphics' } }], 'the file gets the row\'s intention, as the profile is spelled');
});

// --- The proxy's state ------------------------------------------------------------------------

/** Answers reading the proxy's status with status, and the trim's with trim (objects), or 404 for none. */
const statusFetch = (status, seen = [], trim = null) => (url) => {
  const found = url.includes('/trims/') ? trim : status;
  if (!url.includes('/trims/')) seen.push(url);
  if (!found) return { code: 404, body: '<Error><Code>NoSuchKey</Code></Error>' };
  return { code: 200, body: typeof found === 'function' ? found() : found };
};

test('a proxy that is there: a signed link to it, and what the job wrote about it', () => {
  const seen = [];
  const info = { state: 'done', fps: '25/1', frames: 1500, start: 0, width: 1280, height: 720, updated: '2026-11-30T10:00:00Z' };
  const { gas, started } = project({ fetch: statusFetch(info, seen) });
  const r = gas.videoProxy('vid1');
  assert.equal(r.state, 'done');
  assert.match(r.url, /^https:\/\/storage\.googleapis\.com\/proxies-bucket\/proxies\/vid1-0123456789ab\.mp4\?.*X-Goog-Expires=3600&/);
  assert.deepEqual(JSON.parse(JSON.stringify(r.info)), info);
  assert.match(seen[0], /\/proxies-bucket\/proxies\/vid1-0123456789ab\.json\?.*X-Goog-Expires=300&/, 'the status, by ID and content');
  assert.equal(started.length, 0);
});

test('no proxy yet: the job is started once, however many ask, with the file and where to put it', () => {
  const { gas, started } = project();
  assert.deepEqual(JSON.parse(JSON.stringify(gas.videoProxy('vid1'))), { state: 'starting' });
  assert.deepEqual(JSON.parse(JSON.stringify(gas.videoProxy('vid1'))), { state: 'starting' });
  assert.equal(started.length, 1);
  const env = Object.fromEntries(started[0].overrides.containerOverrides[0].env.map((e) => [e.name, e.value]));
  assert.deepEqual(env, { FILE_ID: 'vid1', OBJECT: 'proxies/vid1-0123456789ab', REQUESTED_BY: 'user@example.com' });
});

test('an MXF without an MD5 is named by its size and modified time', () => {
  const { gas, started } = project();
  gas.videoProxy('mxf1');
  assert.equal(started[0].overrides.containerOverrides[0].env.find((e) => e.name === 'OBJECT').value, 'proxies/mxf1-5-20261130100000000');
});

test('being made: how far it has come; a status gone quiet means the job died, and it is started again', () => {
  const fresh = new Date(Date.now() - 20000).toISOString();
  const working = project({ fetch: statusFetch({ state: 'working', percent: 42, updated: fresh }) });
  assert.deepEqual(JSON.parse(JSON.stringify(working.gas.videoProxy('vid1'))), { state: 'working', percent: 42 });
  assert.equal(working.started.length, 0);

  const old = new Date(Date.now() - 4 * 60000).toISOString();
  const stale = project({ fetch: statusFetch({ state: 'working', percent: 42, updated: old }) });
  assert.equal(stale.gas.videoProxy('vid1').state, 'starting');
  assert.equal(stale.started.length, 1);
});

test('a failed proxy: the reason, until the dialog asks to try again', () => {
  const failed = project({ fetch: statusFetch({ state: 'error', message: 'ffmpeg failed (1): Invalid data', updated: '2026-11-30T10:00:00Z' }) });
  assert.deepEqual(JSON.parse(JSON.stringify(failed.gas.videoProxy('vid1'))), { state: 'error', message: 'ffmpeg failed (1): Invalid data' });
  assert.equal(failed.started.length, 0);
  failed.cache['proxy-start:proxies/vid1-0123456789ab'] = '1'; // started a minute ago
  assert.equal(failed.gas.videoProxy('vid1', true).state, 'starting');
  assert.equal(failed.started.length, 1, 'try again starts it even so');
});

test('the errors say what to do: a wrong key, no right to start the job, not a video', () => {
  const badKey = project({ fetch: () => ({ code: 403, body: '<Error><Code>SignatureDoesNotMatch</Code></Error>' }) });
  assert.throws(() => badKey.gas.videoProxy('vid1'), /PROXY_KEY_ID, PROXY_KEY_SECRET\) stämmer inte: SignatureDoesNotMatch/);
  const noRole = project({ runCode: 403 });
  assert.throws(() => noRole.gas.videoProxy('vid1'), /Du får inte starta jobbet som gör förhandsvisningar och nya klipp\. .*"Cloud Run Jobs Executor With Overrides" på jobbet video-proxy/);
  const text = project();
  assert.throws(() => text.gas.videoProxy('txt1'), /"notes\.txt" är ingen video/);
  const unset = project({ props: { DMC_GCP_PROJECT: 'sesport' } });
  assert.throws(() => unset.gas.videoProxy('vid1'), /PROXY_BUCKET/);
});

// --- The profiles and the length ----------------------------------------------------------------

const PROFILE_SHEET = () => new FakeSheet('Video Profiles', [
  ['Profile', 'Codec', 'Frame rate', 'Min duration', 'Max duration'],
  ['Editorial', 'ProRes 422*', '25', '', '0:30:00'],
  ['Long form', 'ProRes 422*', '25', '0:20:00', '2:00:00'],
  ['Graphics', 'ProRes 4444', '25', '', '0:00:30'],
  ['Web', 'H.264*', '25 / 50', '', '2:00:00'],
]);
const PROBED = { 'sesport.duration': '1900', 'sesport.codec': 'ProRes 422 HQ', 'sesport.frameRate': '25', 'sesport.width': '1920' };

test('the length rules: the profiles that allow all but the length, with their limits in seconds', () => {
  const { gas } = project({ sheetName: 'Other', extraSheets: [PROFILE_SHEET()] });
  assert.deepEqual(JSON.parse(JSON.stringify(gas.lengthRules_(PROBED))), { probed: true, profiles: [
    { name: 'Editorial', min: null, max: 1800 },
    { name: 'Long form', min: 1200, max: 7200 },
  ] });
  const at50 = gas.lengthRules_(Object.assign({}, PROBED, { 'sesport.codec': 'H.264 High', 'sesport.frameRate': '50' }));
  assert.deepEqual([...at50.profiles.map((p) => p.name)], ['Web']);
  assert.deepEqual(JSON.parse(JSON.stringify(gas.lengthRules_(Object.assign({}, PROBED, { 'sesport.frameRate': '30' })))),
    { probed: true, profiles: [] }, 'wrong for every profile, whatever the length');
});

test('the length rules: a clip with an intention is judged by that profile only', () => {
  const { gas } = project({ sheetName: 'Other', extraSheets: [PROFILE_SHEET()] });
  const rules = (intention) => JSON.parse(JSON.stringify(gas.lengthRules_(Object.assign({ 'sesport.intention': intention }, PROBED))));
  assert.deepEqual(rules('long form'), { probed: true, profiles: [{ name: 'Long form', min: 1200, max: 7200 }] });
  assert.deepEqual(rules('Graphics'), { probed: true, profiles: [] }, 'its profile does not allow the clip');
  assert.equal(rules('Highlights').profiles.length, 2, 'an intention that is no profile: all of them, as before intentions');
});

test('the length rules: a clip without stored results, or no profiles tab', () => {
  const { gas } = project({ sheetName: 'Other', extraSheets: [PROFILE_SHEET()] });
  assert.deepEqual(JSON.parse(JSON.stringify(gas.lengthRules_({}))), { probed: false, profiles: [] });
  const none = project();
  assert.deepEqual(JSON.parse(JSON.stringify(none.gas.lengthRules_(PROBED))), { probed: true, profiles: [] });
});

test('a proxy that is there comes with the length rules, read from the file\'s stored results', () => {
  const info = { state: 'done', fps: '25/1', frames: 47500, start: 0, width: 1280, height: 720, updated: '2026-11-30T10:00:00Z' };
  const { gas } = project({ sheetName: 'Other', fetch: statusFetch(info), extraSheets: [PROFILE_SHEET()],
    files: { vid1: { id: 'vid1', name: 'Mål.mov', mimeType: 'video/quicktime', md5Checksum: '0123456789abcdef', properties: PROBED } } });
  const r = gas.videoProxy('vid1');
  assert.deepEqual([...r.rules.profiles.map((p) => p.name)], ['Editorial', 'Long form']);
});

// --- Trimming -----------------------------------------------------------------------------------

const DONE = { state: 'done', fps: '25/1', frames: 1500, start: 0, width: 1280, height: 720, updated: '2026-11-30T10:00:00Z' };
const MD5 = '0123456789abcdef0123';
const envOf = (started) => Object.fromEntries(started.overrides.containerOverrides[0].env.map((e) => [e.name, e.value]));
const fresh = () => new Date(Date.now() - 5000).toISOString();

test('the window learns what it needs to trim: the content and its name', () => {
  const { gas } = project({ fetch: statusFetch(DONE),
    files: { vid1: { id: 'vid1', name: 'Mål.mov', mimeType: 'video/quicktime', md5Checksum: MD5, size: '100',
      properties: { 'sesport.trimmedFrom': 'rev-1', 'sesport.trimmedAt': '2026-11-30T09:30:00Z', 'sesport.trimmedBy': 'a@b' } } } });
  const r = gas.videoProxy('vid1');
  assert.deepEqual(JSON.parse(JSON.stringify(r.file)), { md5: MD5, name: 'Mål.mov', size: 100, trimmable: true });
});

test('Spara trim starts the job in trim mode with the frames, the content it saw and a run ID', () => {
  const { gas, started, cache } = project({ fetch: statusFetch(DONE) });
  const r = gas.saveTrim('vid1', 20, 69, MD5);
  assert.match(r.run, /^[0-9a-f-]{36}$/);
  assert.deepEqual(envOf(started[0]), { REQUESTED_BY: 'user@example.com', FILE_ID: 'vid1', OBJECT: 'trims/vid1', EXPECTED_MD5: MD5,
    RUN_ID: r.run, MODE: 'trim', IN_FRAME: '20', OUT_FRAME: '69' });
  assert.equal(cache['trim-start:vid1'], r.run);
  assert.throws(() => gas.saveTrim('vid1', 20, 69, MD5), /Ett nytt klipp görs redan/, 'not twice at once');
});

test('Spara trim refuses a changed file, wrong points, the whole clip, a running trim, a format it cannot write, or too big a result', () => {
  const p = (o = {}) => project(Object.assign({ fetch: statusFetch(DONE) }, o));
  assert.throws(() => p().gas.saveTrim('vid1', 20, 69, 'old-md5'), /har ändrats sedan fönstret öppnades/);
  assert.throws(() => p().gas.saveTrim('vid1', 70, 69, MD5), /In- och ut-punkten stämmer inte/);
  assert.throws(() => p().gas.saveTrim('vid1', 0, 1500, MD5), /In- och ut-punkten stämmer inte/, 'past the last frame');
  assert.throws(() => p().gas.saveTrim('vid1', 0, 1499, MD5), /Sätt en in- eller ut-punkt först/);
  const running = p({ fetch: statusFetch(DONE, [], { state: 'working', action: 'trim', run: 'x', updated: fresh() }) });
  assert.throws(() => running.gas.saveTrim('vid1', 20, 69, MD5), /Ett nytt klipp görs redan/);
  const avi = p({ files: { vid1: { id: 'vid1', name: 'a.avi', mimeType: 'video/x-msvideo', md5Checksum: MD5 } } });
  assert.throws(() => avi.gas.saveTrim('vid1', 20, 69, MD5), /bara \.mov, \.mp4 och \.mxf/);
  const huge = p({ files: { vid1: { id: 'vid1', name: 'a.mov', mimeType: 'video/quicktime', md5Checksum: MD5, size: String(100e9) } } });
  assert.throws(() => huge.gas.saveTrim('vid1', 0, 999, MD5), /ungefär 67 GB, och här går det att spara klipp upp till 24 GB/);
  for (const x of [running, avi, huge]) assert.equal(x.started.length, 0);
});

test('following a trim: starting until this run reports, its progress, and an error or a job gone quiet', () => {
  let trim = { state: 'done', action: 'trim', run: 'old-run', md5: 'x', updated: fresh() };
  const { gas, cache } = project({ fetch: statusFetch(DONE, [], () => trim) });
  cache['trim-start:vid1'] = 'run-1';
  assert.equal(gas.trimStatus('vid1', 'run-1').state, 'starting', 'an earlier trim\'s "done" is not this one');
  trim = { state: 'working', action: 'trim', step: 'trim', percent: 40, run: 'run-1', updated: fresh() };
  assert.deepEqual(JSON.parse(JSON.stringify(gas.trimStatus('vid1', 'run-1'))),
    { state: 'working', action: 'trim', step: 'trim', percent: 40, id: '', name: '', message: '' });
  trim = { state: 'error', action: 'trim', message: 'Klippet ändrades medan det trimmades.', run: 'run-1', updated: fresh() };
  assert.equal(gas.trimStatus('vid1', 'run-1').message, 'Klippet ändrades medan det trimmades.');
  trim = { state: 'working', action: 'trim', step: 'trim', percent: 40, run: 'run-1', updated: new Date(Date.now() - 4 * 60000).toISOString() };
  assert.match(gas.trimStatus('vid1', 'run-1').message, /Jobbet avbröts/);
  delete cache['trim-start:vid1'];
  trim = null;
  assert.match(gas.trimStatus('vid1', 'run-2').message, /Trimningen startade inte/);
});

test('a clip being trimmed opens as "trimming", so the window follows the trim', () => {
  const { gas } = project({ fetch: statusFetch(DONE, [], { state: 'working', action: 'trim', run: 'r', updated: fresh() }) });
  assert.deepEqual(JSON.parse(JSON.stringify(gas.videoProxy('vid1'))), { state: 'trimming' });
});

// --- Proxies in advance, and leaving the inbox -------------------------------------------------------

test('Ready for edit: an empty cell gets "Yes" when the proxy is there, else the job ("Waiting to start job..."); others are left alone', () => {
  const inbox = new FakeSheet('Video Inbox', [['Drive file ID', 'Name', 'Probe status', 'Ready for edit'],
    ['vid1', 'Mål.mov', '', ''], ['mxf1', 'a.mxf', '', ''], ['txt1', 'notes.txt', '', ''], ['vid2', 'b.mov', '', 'Working on it...'],
    ['gone', 'gone.mov', '', '']]);
  const { gas, started } = project({ sheetName: 'Other', extraSheets: [inbox],
    fetch: (url) => (url.includes('/proxies/mxf1-') ? { code: 200, body: DONE } : { code: 404, body: '<Error><Code>NoSuchKey</Code></Error>' }) });
  const files = [{ id: 'vid1', mimeType: 'video/quicktime' }, { id: 'mxf1', mimeType: 'application/mxf' }, { id: 'txt1', mimeType: 'text/plain' },
    { id: 'vid2', mimeType: 'video/quicktime' }, { id: 'gone', mimeType: 'video/quicktime' }];
  assert.equal(gas.startInboxProxies_(inbox, files, ['', '', '', 'Working on it...', '']), 1);
  assert.deepEqual(started.map((r) => envOf(r).FILE_ID), ['vid1']);
  assert.deepEqual(inbox.getRange(2, 4, 5, 1).getValues().map((r) => r[0]),
    ['Waiting to start job...', 'Yes', '', 'Working on it...', ''], 'gone: Drive does not know it, so left empty for the next try');
  const off = project({ sheetName: 'Other', props: { DMC_GCP_PROJECT: 'sesport' }, extraSheets: [inbox] });
  assert.equal(off.gas.startInboxProxies_(inbox, files, ['', '', '', '', '']), 0, 'not set up: nothing');
});

test('the window starting a proxy writes "Waiting to start job..." in the clip\'s row', () => {
  const inbox = new FakeSheet('Video Inbox', [['Drive file ID', 'Name', 'Ready for edit'], ['vid1', 'Mål.mov', '']]);
  const { gas } = project({ sheetName: 'Other', extraSheets: [inbox] });
  assert.equal(gas.videoProxy('vid1').state, 'starting');
  assert.equal(inbox.getRange(2, 3).getValue(), 'Waiting to start job...');
});

test('leaving the inbox: the proxies and the trim status go, and the file is otherwise untouched', () => {
  const calls = [];
  const { gas, updates, removed, revisions } = project({ fetch: (url, options) => {
    calls.push(`${(options.method || 'get').toUpperCase()} ${decodeURIComponent(url.replace('https://storage.googleapis.com/storage/v1/b/proxies-bucket/o', ''))}`);
    if (url.includes('prefix=proxies')) return { code: 200, body: { items: [{ name: 'proxies/vid1-aaa.mp4' }, { name: 'proxies/vid1-aaa.json' }] } };
    if (url.includes('prefix=trims')) return { code: 200, body: { items: [{ name: 'trims/vid1.json' }] } };
    return { code: 204, body: '' };
  } });
  revisions.vid1 = ['rev-1', 'rev-2'];
  assert.equal(gas.leaveInbox_('vid1'), 3);
  assert.deepEqual(removed, [], 'its versions are not touched');
  assert.deepEqual(updates, []);
  assert.deepEqual(calls, ['GET ?fields=items(name)&prefix=proxies/vid1-', 'GET ?fields=items(name)&prefix=trims/vid1.',
    'DELETE /proxies/vid1-aaa.mp4', 'DELETE /proxies/vid1-aaa.json', 'DELETE /trims/vid1.json']);
});

test('leaving the inbox: a failure is logged and never stops it', () => {
  const { gas } = project({ fetch: () => ({ code: 403, body: 'forbidden' }) });
  assert.equal(gas.leaveInbox_('vid1'), 0);
  assert.ok(gas.fakes.logs.some((l) => l.includes('The proxies of vid1 were not deleted')));
});

// --- Konvertera… (convert.js) -------------------------------------------------------------------------

const INBOX_ALL = ['Drive file ID', 'Name', 'Drive modified', 'Action', 'Size', 'Duration', 'Frame rate', 'Width', 'Height', 'Codec', 'Mbit',
  'Scan', 'Bit depth', 'Alpha', 'Audio', 'Probe status', 'Ready for edit'];
const PHONE = { 'sesport.codec': 'H.264 High', 'sesport.frameRate': '25', 'sesport.width': '1920', 'sesport.height': '1080', 'sesport.mbit': '17',
  'sesport.scan': 'Progressive', 'sesport.bitDepth': '8', 'sesport.alpha': 'No', 'sesport.audio': 'stereo (2 ch)', 'sesport.duration': '60' };

/** A project with Video Profiles (rows under PROFILE_HEADERS) and vid1 as name with properties. */
function converting({ profiles, name = 'phone.mp4', props = PHONE, fetch = statusFetch(DONE) }) {
  const headers = ['Profile', 'Codec', 'Frame rate', 'Width', 'Height', 'Max Mbit', 'Scan', 'Audio', 'Max duration', 'Bit depth'];
  return project({ sheetName: 'Other', fetch, extraSheets: [new FakeSheet('Video Inbox', [INBOX_ALL]),
    new FakeSheet('Video Profiles', [headers, ...profiles])],
  files: { vid1: { id: 'vid1', name, mimeType: 'video/mp4', md5Checksum: MD5, size: String(128e6), properties: props } } });
}
// Every profile's plan (conversionOptions_), whatever the clip's intention.
const optionsOf = (gas) => Object.fromEntries(JSON.parse(JSON.stringify(gas.conversionOptions_(gas.Drive.Files.get('vid1')).options))
  .map((o) => [o.key, o]));

test('converting: a target per profile, from the clip and the profile\'s rules', () => {
  const { gas } = converting({ profiles: [
    ['Playout', 'ProRes 422*', 25, 1920, 1080, '', 'Progressive', '8 × mono (8 ch)', '0:10:00', ''],
    ['Small ProRes', 'ProRes 422*', 25, '', '', 120, '', '', '', ''],
    ['Web', 'H.264 High', 25, 1280, 720, 10, '', '', '', 8],
    ['Fifty', '', 50, '', '', '', '', '', '', ''],
    ['As it is', 'H.264*', '', '', '', '', '', '', '', ''],
    ['Portrait', '', '', 1080, 1920, '', '', '', '', ''],
  ] });
  const o = optionsOf(gas);
  assert.equal(o.Playout.ok, true);
  assert.deepEqual(o.Playout.target, { video: { codec: 'prores', pixFmt: 'yuv422p10le', prores: 3 }, width: null, height: null, scan: null,
    audio: [1, 1, 1, 1, 1, 1, 1, 1], fps: null, container: 'mov', label: 'ProRes 422 HQ, .mov' });
  assert.deepEqual(o.Playout.changes, ['H.264 High → ProRes 422 HQ', 'ljud stereo (2 ch) → 8 × mono (8 ch)', '.mp4 → .mov']);
  assert.equal(o.Playout.max, 600);
  assert.ok(o.Playout.gb > 1 && o.Playout.gb < 2, `about 1.5 GB a minute (${o.Playout.gb})`);
  assert.equal(o['Small ProRes'].target.video.prores, 1, 'HQ and 422 are over 120 Mbit at 1080p25: LT');
  assert.deepEqual(o.Web.target.video, { codec: 'h264', pixFmt: 'yuv420p', profile: 'high', kbit: 6900, maxKbit: 10000 }, '0.3 bits a pixel at 720p25, under the profile\'s 10');
  assert.equal(o.Web.target.width, 1280);
  assert.equal(o.Web.target.container, 'mp4', 'an .mp4 stays one');
  assert.deepEqual(o.Web.changes, ['H.264 High kodas om', '1920×1080 → 1280×720']);
  assert.equal(o.Fifty.ok, true, 'a new frame rate: frames repeated');
  assert.equal(o.Fifty.target.fps, '50');
  assert.deepEqual(o.Fifty.target.video, { codec: 'h264', pixFmt: 'yuv420p', profile: 'high', kbit: 17000, maxKbit: 25500 });
  assert.deepEqual(o.Fifty.changes, ['H.264 High kodas om', '25 → 50 fps']);
  assert.ok(o.Fifty.warnings.some((w) => /bilder upprepas: samma längd/.test(w)));
  assert.equal(o['As it is'].reason, 'Klippet godkänns redan.');
  assert.match(o.Portrait.reason, /ett annat bildformat/);
});

test('converting: too little to work with is refused or warned about; silence and interlacing are said', () => {
  const profile = [['P', 'ProRes 422 HQ', '', '', '', '', 'Interlaced TFF', 'stereo (2 ch)', '', '']];
  const thin = optionsOf(converting({ profiles: profile, props: Object.assign({}, PHONE, { 'sesport.mbit': '2' }) }).gas);
  assert.match(thin.P.reason, /för hårt komprimerat \(2 Mbit\/s\)/);
  const meagre = optionsOf(converting({ profiles: profile, props: Object.assign({}, PHONE, { 'sesport.mbit': '4', 'sesport.audio': 'none' }) }).gas);
  assert.equal(meagre.P.ok, true);
  assert.equal(meagre.P.target.scan, 'tff', 'progressive flagged as interlaced');
  assert.ok(meagre.P.warnings.some((w) => /hårt komprimerat/.test(w)));
  assert.ok(meagre.P.warnings.some((w) => /tyst ljud/.test(w)));
});

test('converting: an MXF can become a .mov as it is, also unprobed; and is never written as MXF', () => {
  const { gas } = converting({ profiles: [], name: 'clip.mxf', props: {} });
  const r = JSON.parse(JSON.stringify(gas.conversionPlan('vid1')));
  assert.equal(r.probed, false);
  assert.deepEqual([r.plan.key, r.plan.ok, r.plan.target.video, r.plan.target.container], ['.mov', true, 'copy', 'mov']);
  const prores = optionsOf(converting({ profiles: [['P', 'ProRes 422 HQ', '', '', '', '', '', '8 × mono (8 ch)', '', '']], name: 'clip.mxf',
    props: Object.assign({}, PHONE, { 'sesport.codec': 'ProRes 422 HQ', 'sesport.mbit': '180', 'sesport.bitDepth': '10' }) }).gas);
  assert.equal(prores.P.target.video, 'copy', 'only the audio changes: the picture is copied');
  assert.equal(prores.P.target.container, 'mov');
});

const withIntention = (intention, props = PHONE) => Object.assign({ 'sesport.intention': intention }, props);

test('Transkodera och Spara converts to the clip\'s intention only: nothing to choose', () => {
  const profiles = [['Playout', 'ProRes 422*', 25, '', '', '', '', '', '', ''], ['Fifty', '', 50, '', '', '', '', '', '', ''],
    ['As it is', 'H.264*', '', '', '', '', '', '', '', '']];
  const plan = (props) => JSON.parse(JSON.stringify(converting({ profiles, props }).gas.conversionPlan('vid1')));
  const playout = plan(withIntention('playout'));
  assert.deepEqual([playout.intention, playout.plan.key, playout.plan.label], ['Playout', 'Playout', 'ProRes 422 HQ, .mov'], 'as the profile is spelled');
  assert.deepEqual(plan(withIntention('As it is')), { probed: true, intention: 'As it is', plan: null, reason: 'Klippet godkänns redan.' });
  assert.deepEqual(plan(PHONE), { probed: true, intention: '', plan: null, reason: 'Du kan inte ändra ett klipp som inte har en Intention' });
  assert.equal(plan(withIntention('Highlights')).reason, 'Du kan inte ändra ett klipp som inte har en Intention');
  const mxf = converting({ profiles, name: 'clip.mxf', props: withIntention('As it is') }).gas.conversionPlan('vid1');
  assert.deepEqual([mxf.plan.key, mxf.plan.target.container], ['As it is', 'mov'], 'an MXF is never kept as MXF: always something to do');
});

test('Konvertera starts the job in trim mode with the target, worked out again here', () => {
  const { gas, started } = converting({ profiles: [['Playout', 'ProRes 422*', 25, '', '', '', '', '', '', ''],
    ['Fifty', '', 50, '', '', '', '', '', '', '']], props: withIntention('Playout') });
  const r = gas.saveConversion('vid1', 'Playout', 0, 1499, MD5);
  const env = envOf(started[0]);
  assert.equal(env.MODE, 'trim');
  assert.equal(env.RUN_ID, r.run);
  assert.deepEqual([env.IN_FRAME, env.OUT_FRAME, env.TRIMMED], ['0', '1499', '0'], 'the whole clip: not trimmed');
  const cut = converting({ profiles: [['Playout', 'ProRes 422*', 25, '', '', '', '', '', '', '']], props: withIntention('Playout') });
  cut.gas.saveConversion('vid1', 'Playout', 10, 1499, MD5);
  assert.equal(envOf(cut.started[0]).TRIMMED, '1', 'with an in point: trimmed too');
  assert.equal(JSON.parse(env.TARGET).label, 'ProRes 422 HQ, .mov');
  const interlaced = withIntention('Fifty', Object.assign({}, PHONE, { 'sesport.scan': 'Interlaced TFF' }));
  const again = converting({ profiles: [['Fifty', '', 50, '', '', '', '', '', '', '']], props: interlaced });
  assert.throws(() => again.gas.saveConversion('vid1', 'Fifty', 0, 1499, MD5), /sammanflätade klipp/);
  const changed = converting({ profiles: [['Fifty', '', 50, '', '', '', '', '', '', ''], ['Nope', '', 25, '', '', '', '', '', '', '']],
    props: withIntention('Fifty') });
  assert.throws(() => changed.gas.saveConversion('vid1', 'Nope', 0, 1499, MD5), /Klippets Intention är nu Fifty/, 'changed since the window opened');
  assert.equal(again.started.length, 0);
  const fifty = converting({ profiles: [['Fifty', '', 50, '', '', '', '', '', '', '']], props: withIntention('Fifty') });
  fifty.gas.saveConversion('vid1', 'Fifty', 0, 1499, MD5);
  assert.equal(JSON.parse(envOf(fifty.started[0]).TARGET).fps, '50', 'the new frame rate goes to the job');
});

test('Konvertera refuses a result too big for the job, and says to trim', () => {
  const long = withIntention('Playout', Object.assign({}, PHONE, { 'sesport.duration': '3600' }));
  const { gas, started } = converting({ profiles: [['Playout', 'ProRes 422 HQ', 25, '', '', '', '', '', '', '']], props: long });
  assert.throws(() => gas.saveConversion('vid1', 'Playout', 0, 1499, MD5), /ungefär \d+ GB, och här går det upp till 24 GB/);
  assert.equal(started.length, 0);
});

test('converting: a new frame rate goes up to the highest allowed (23.976 → 50, not 25), or down; NTSC rates as ratios', () => {
  const film = Object.assign({}, PHONE, { 'sesport.frameRate': '23.976' });
  const o = optionsOf(converting({ profiles: [['Both', '', '25 / 50', '', '', '', '', '', '', ''], ['NTSC', '', 29.97, '', '', '', '', '', '', '']],
    props: film }).gas);
  assert.equal(o.Both.target.fps, '50');
  assert.deepEqual(o.Both.changes, ['H.264 High kodas om', '23,976 → 50 fps']);
  assert.equal(o.NTSC.target.fps, '30000/1001');
  const fast = optionsOf(converting({ profiles: [['Fifty', '', 50, '', '', '', '', '', '', '']],
    props: Object.assign({}, PHONE, { 'sesport.frameRate': '59.94' }) }).gas);
  assert.equal(fast.Fifty.target.fps, '50');
  assert.ok(fast.Fifty.warnings.some((w) => /hoppas över/.test(w)));
  const odd = optionsOf(converting({ profiles: [['Odd', '', 12, '', '', '', '', '', '', '']], props: film }).gas);
  assert.match(odd.Odd.reason, /Bildfrekvensen 23,976 kan inte bli 12/);
});

test('converting: H.264 and H.265 are written as .mp4, also from a ProRes .mov', () => {
  const prores = Object.assign({}, PHONE, { 'sesport.codec': 'ProRes 422', 'sesport.mbit': '120', 'sesport.bitDepth': '10' });
  const o = optionsOf(converting({ profiles: [['Web', 'H.264 High', '', '', '', 20, '', '', '', '']], name: 'Elitloppet_Prores.mov', props: prores }).gas);
  assert.equal(o.Web.target.container, 'mp4');
  assert.equal(o.Web.label, 'H.264 High, .mp4');
  assert.ok(o.Web.changes.includes('.mov → .mp4'));
});


// --- Mailing whoever started a new clip -----------------------------------------------------------

test('a new clip being made is remembered with who started it, and they are mailed once it is done', () => {
  let trim = null;
  const { gas } = project({ sheetName: 'Video Inbox', fetch: statusFetch(DONE, [], () => trim) });
  const { run } = gas.saveTrim('vid1', 20, 69, MD5);
  const jobs = () => JSON.parse(gas.fakes.properties.getProperty('NEW_CLIP_JOBS'));
  assert.deepEqual(jobs().map((j) => [j.run, j.fileId, j.from, j.by]), [[run, 'vid1', 'Mål.mov', 'user@example.com']]);
  assert.equal(gas.mailFinishedNewClips_(), 0, 'no status yet: waits');
  trim = { state: 'working', action: 'trim', run, updated: fresh() };
  assert.equal(gas.mailFinishedNewClips_(), 0, 'working: waits');
  assert.equal(jobs().length, 1);
  trim = { state: 'done', action: 'trim', run, id: 'NEW1', name: 'Mål-TRIM.mov', seconds: 2, updated: fresh() };
  assert.equal(gas.mailFinishedNewClips_(), 1);
  const [mail] = gas.fakes.mail;
  assert.equal(mail.to, 'user@example.com');
  assert.equal(mail.subject, 'Nytt klipp klart: Mål-TRIM.mov');
  assert.match(mail.body, /Mål-TRIM\.mov är klart: utklippt från Mål\.mov, som är orört/);
  assert.match(mail.body, /https:\/\/drive\.google\.com\/file\/d\/NEW1/);
  assert.match(mail.body, /#gid=/, 'a link to Video Inbox');
  assert.deepEqual(jobs(), [], 'forgotten once mailed');
  assert.equal(gas.mailFinishedNewClips_(), 0);
  assert.equal(gas.fakes.mail.length, 1, 'once');
});

test('a new clip that failed, or whose job died, is mailed about too; another run\'s status is not this one', () => {
  let trim = { state: 'done', action: 'convert', run: 'someone-else', id: 'X', name: 'x.mp4', updated: fresh() };
  const { gas } = project({ sheetName: 'Video Inbox', fetch: statusFetch(DONE, [], () => trim) });
  const { run } = gas.saveTrim('vid1', 20, 69, MD5);
  assert.equal(gas.mailFinishedNewClips_(), 0, 'not this run');
  trim = { state: 'error', action: 'convert', run, message: 'HDR-klipp kan inte transkoderas än.', updated: fresh() };
  assert.equal(gas.mailFinishedNewClips_(), 1);
  assert.equal(gas.fakes.mail[0].subject, 'Det nya klippet blev inte klart: Mål.mov');
  assert.match(gas.fakes.mail[0].body, /HDR-klipp kan inte transkoderas än/);
  const died = project({ sheetName: 'Video Inbox', fetch: statusFetch(DONE, [], () => trim) });
  const r2 = died.gas.saveTrim('vid1', 20, 69, MD5);
  trim = { state: 'working', action: 'trim', run: r2.run, updated: new Date(Date.now() - 10 * 60000).toISOString() };
  assert.equal(died.gas.mailFinishedNewClips_(), 1);
  assert.match(died.gas.fakes.mail[0].body, /avbröts/);
});

// --- Bilder → Normalisera bilder ------------------------------------------------------------------

function normalising({ answer = 'YES', status = () => null } = {}) {
  const imageFolder = {
    IMG: [
      { id: 'L', name: 'wide.png', mimeType: 'image/png', modifiedTime: '2026-12-01T10:00:00Z', size: '1', imageMediaMetadata: { width: 1000, height: 800 } },
      { id: 'P', name: 'tall.jpg', mimeType: 'image/jpeg', modifiedTime: '2026-12-01T10:00:00Z', size: '1', imageMediaMetadata: { width: 600, height: 900 } },
      { id: 'OK', name: 'ok.png', mimeType: 'image/png', modifiedTime: '2026-12-01T10:00:00Z', size: '1', imageMediaMetadata: { width: 1920, height: 1080 } },
      { id: 'SQ', name: 'sq.png', mimeType: 'image/png', modifiedTime: '2026-12-01T10:00:00Z', size: '1', imageMediaMetadata: { width: 500, height: 500 } },
      { id: 'R', name: 'photo.jpg', mimeType: 'image/jpeg', modifiedTime: '2026-12-01T10:00:00Z', size: '1', imageMediaMetadata: { width: 4000, height: 3000, rotation: 1 } },
      { id: 'S', name: 'logo.svg', mimeType: 'image/svg+xml', modifiedTime: '2026-12-01T10:00:00Z', size: '1' },
    ],
  };
  const p = project({ props: Object.assign({ IMAGES_FOLDER_ID: 'IMG' }, PROPS),
    fetch: (url) => (url.includes('/images/normalise') ? (status() ? { code: 200, body: status() } : { code: 404, body: '<Error><Code>NoSuchKey</Code></Error>' }) : { code: 404, body: '' }) });
  p.gas.Drive.Files.list = (args) => ({ files: imageFolder[/'([^']+)' in parents/.exec(args.q)[1]] || [] });
  const ui = p.gas.SpreadsheetApp.getUi();
  ui.ButtonSet.YES_NO = 'YES_NO';
  ui.Button = { YES: 'YES', NO: 'NO' };
  ui.alert = (title, text) => { p.alerts.push({ title, text }); return answer; };
  return p;
}

test('Normalisera bilder says what will change and what is left alone, and starts the job when asked to', () => {
  const { gas, alerts, started } = normalising();
  gas.normaliseImages();
  assert.equal(alerts[0].title, 'Normalisera 2 bilder?');
  assert.match(alerts[0].text, /^1 liggande blir 1920 × 1080 och 1 stående blir 720 × 1080/);
  assert.match(alerts[0].text, /originalen går inte att få tillbaka/);
  assert.match(alerts[0].text, /Lämnas som de är: 1 kvadratiska, 1 roterade foton, 1 i andra format än PNG och JPEG\./);
  const env = envOf(started[0]);
  assert.deepEqual([env.MODE, env.FOLDER_ID, env.OBJECT], ['images', 'IMG', 'images/normalise']);
  const jobs = JSON.parse(gas.fakes.properties.getProperty('IMAGE_NORMALISE_JOBS'));
  assert.deepEqual(jobs.map((j) => [j.run, j.by]), [[env.RUN_ID, 'user@example.com']]);

  const no = normalising({ answer: 'NO' });
  no.gas.normaliseImages();
  assert.equal(no.started.length, 0, 'not started when the answer is no');
});

test('Normalisera bilder is refused while a run is working', () => {
  const { gas, started } = normalising({ status: () => ({ state: 'working', run: 'x', updated: fresh() }) });
  assert.throws(() => gas.normaliseImages(), /normaliseras redan/);
  assert.equal(started.length, 0);
});

test('whoever started Normalisera bilder is mailed when it is done, with what failed', () => {
  let status = null;
  const p = normalising({ status: () => status });
  p.gas.normaliseImages();
  const run = envOf(p.started[0]).RUN_ID;
  assert.equal(p.gas.mailFinishedImageJobs_(), 0, 'no status yet');
  status = { state: 'working', run, total: 2, done: 1, changed: [], failed: [], updated: fresh() };
  assert.equal(p.gas.mailFinishedImageJobs_(), 0, 'working');
  status = { state: 'done', run, total: 2, done: 2, changed: ['wide.png'], failed: [{ name: 'tall.jpg', message: 'ffmpeg failed' }], updated: fresh() };
  assert.equal(p.gas.mailFinishedImageJobs_(), 1);
  const [mail] = p.gas.fakes.mail;
  assert.equal(mail.to, 'user@example.com');
  assert.equal(mail.subject, 'Bilderna är normaliserade, 1 misslyckades');
  assert.match(mail.body, /1 av 2 bilder har nu 1920 × 1080 eller 720 × 1080/);
  assert.match(mail.body, /tall\.jpg: ffmpeg failed/);
  assert.deepEqual(JSON.parse(p.gas.fakes.properties.getProperty('IMAGE_NORMALISE_JOBS')), []);
  assert.ok(p.gas.SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Image Assets'), 'Image Assets rebuilt');
});
