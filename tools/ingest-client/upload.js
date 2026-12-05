#!/usr/bin/env node
// Uploads a clip through the delivery API, as a supplier would (docs/ingest-api/supplier-guide.md).
//
//   node tools/ingest-client/upload.js [FILE] [--metadata FILE.json] [--external-id ID] [--no-md5] [--no-follow]
//   node tools/ingest-client/upload.js status ID_OR_EXTERNAL_ID
//
// Without FILE, a file picker opens (macOS). Then it asks for the metadata (or reads --metadata, a
// JSON object like the guide's "metadata"), shows what it will send, computes the MD5, announces the
// clip, uploads it in resumable 64 MiB chunks, and follows the delivery until it is checked.
//
// Where to and as whom, from the environment or ~/.config/sesport-ingest.json ({"api": …, "key": …}):
//   SESPORT_INGEST_API   e.g. https://ingest.sesport.tv, or http://localhost:8787 for mock-receiver.js
//   SESPORT_INGEST_KEY   the supplier key (never printed)
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');
const { execFileSync } = require('node:child_process');
const { deliveryApi, uploadFile, md5File, follow, checkMetadata, ApiError } = require('./src/client');

const CONFIG = path.join(os.homedir(), '.config', 'sesport-ingest.json');
const LAST = path.join(os.homedir(), '.config', 'sesport-ingest-last.json');

function config() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { /* none */ }
  const api = process.env.SESPORT_INGEST_API || file.api;
  const key = process.env.SESPORT_INGEST_KEY || file.key;
  if (!api || !key) {
    console.error(`Set SESPORT_INGEST_API and SESPORT_INGEST_KEY, or put {"api": "…", "key": "…"} in ${CONFIG}.\n` +
      'To try it locally: node tools/ingest-client/mock-receiver.js, then SESPORT_INGEST_API=http://localhost:8787 SESPORT_INGEST_KEY=test');
    process.exit(2);
  }
  return { api, key };
}

function args(argv) {
  const out = { flags: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--metadata' || a === '--external-id') out.flags[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) out.flags[a.slice(2)] = true;
    else out.rest.push(a);
  }
  return out;
}

function pickFile() {
  try {
    return execFileSync('osascript', ['-e',
      'POSIX path of (choose file with prompt "Choose a clip to upload" of type {"public.movie"})'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return '';
  }
}

const mb = (n) => (n / 1024 ** 2).toFixed(1) + ' MB';
const gb = (n) => (n / 1024 ** 3).toFixed(2) + ' GB';
const size = (n) => (n >= 1024 ** 3 ? gb(n) : mb(n));

function bar(label, done, total, started) {
  const pct = total ? done / total : 1;
  const secs = (Date.now() - started) / 1000;
  const rate = secs > 0 ? done / secs : 0;
  const left = rate > 0 ? Math.round((total - done) / rate) : 0;
  const w = 30;
  const line = `${label} [${'#'.repeat(Math.round(pct * w)).padEnd(w)}] ${(pct * 100).toFixed(0).padStart(3)}%  ` +
    `${size(done)} of ${size(total)}  ${(rate * 8 / 1e6).toFixed(0)} Mbit/s` + (done < total && left ? `  ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left` : '');
  process.stdout.write('\r' + line.padEnd(100));
}

async function askMetadata(rl, api, last) {
  const ask = async (q, dflt) => {
    const a = (await rl.question(dflt ? `${q} [${dflt}]: ` : `${q}: `)).trim();
    return a || dflt || '';
  };
  let sports = [];
  try { sports = await api.sports(); } catch (e) { console.log(`(Could not list sports: ${e.message})`); }
  let intentions = [];
  try { intentions = await api.intentions(); } catch (e) { console.log(`(Could not list intentions: ${e.message})`); }
  const m = {};
  while (!m.title) m.title = await ask('Title (required)', '');
  if (sports.length) console.log('Sports: ' + sports.map((s, i) => `${i + 1}. ${s.name}`).join('  ') + '   (a number, or any text)');
  while (!m.sport) {
    const a = await ask('Sport (required)', last.sport);
    m.sport = /^\d+$/.test(a) && sports[a - 1] ? sports[a - 1].name : a;
  }
  const sport = sports.find((s) => s.name.toLowerCase() === m.sport.toLowerCase());
  if (sport && sport.leagues.length) console.log('Leagues: ' + sport.leagues.map((l, i) => `${i + 1}. ${l}`).join('  ') + '   (a number, any text, or empty)');
  const league = await ask('League', last.sport === m.sport ? last.league : '');
  if (league) m.league = sport && /^\d+$/.test(league) && sport.leagues[league - 1] ? sport.leagues[league - 1] : league;
  if (intentions.length) console.log('Intentions: ' + intentions.map((x, i) => `${i + 1}. ${x}`).join('  ') + '   (a number, any text, or empty)');
  const intention = await ask('Intention (what the clip is for)', last.intention);
  if (intention) m.intention = /^\d+$/.test(intention) && intentions[intention - 1] ? intentions[intention - 1] : intention;
  const editor = await ask('Editor', last.editor);
  if (editor) m.editor = editor;
  const description = await ask('Description', '');
  if (description) m.description = description;
  console.log('Rights: leave empty for all.');
  const r = last.rights || {};
  const list = (s) => s.split(/[\s,]+/).filter(Boolean);
  const territories = list((await ask('  Territories (e.g. SE, NO)', (r.territories || []).join(', '))).toUpperCase());
  const platforms = list((await ask('  Platforms (linear, streaming, social)', (r.platforms || []).join(', '))).toLowerCase());
  const from = await ask('  From (YYYY-MM-DD)', '');
  const to = await ask('  To (YYYY-MM-DD)', '');
  m.rights = {};
  if (territories.length) m.rights.territories = territories;
  if (platforms.length) m.rights.platforms = platforms;
  if (from) m.rights.from = from;
  if (to) m.rights.to = to;
  return m;
}

function showDelivery(d) {
  const t = d.technical;
  console.log(`\n${new Date().toLocaleTimeString()}  ${d.status}${d.error ? ': ' + d.error : ''}`);
  if (d.notes && d.notes.length) console.log('  Notes: ' + d.notes.join('; '));
  if (t) {
    console.log(t.accepted ? `  Accepted for: ${t.intention}` : `  Not accepted${t.intention ? ' for ' + t.intention : ''}: ${t.reasons.join('; ')}`);
    if (t.probe) console.log('  Found: ' + Object.entries(t.probe).map(([k, v]) => `${k} ${v}`).join(', '));
  }
  if (d.review && d.review.state !== 'pending') console.log(`  Review: ${d.review.state}`);
}

async function status(api, which) {
  let d;
  try { d = await api.get(which); } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
    d = await api.find(which);
  }
  console.log(JSON.stringify(d, null, 2));
}

async function run() {
  const { flags, rest } = args(process.argv.slice(2));
  const { api: url, key } = config();
  const api = deliveryApi({ api: url, key });
  if (rest[0] === 'status') {
    if (!rest[1]) throw new Error('Usage: upload.js status ID_OR_EXTERNAL_ID');
    return status(api, rest[1]);
  }
  const prepared = await prepare(flags, rest, api, url);
  if (!prepared) return;
  const { file, delivery } = prepared;

  if (!flags['no-md5']) {
    const started = Date.now();
    delivery.md5 = await md5File(file, (n) => bar('MD5     ', n, delivery.size, started));
    process.stdout.write('\n');
  }
  const { created, delivery: d } = await api.announce(delivery);
  console.log(`${created ? 'Announced' : 'Already announced'}: ${d.id} (${d.externalId}), ${d.status}`);
  if (d.notes && d.notes.length) console.log('  Notes: ' + d.notes.join('; '));
  if (d.status === 'awaiting_upload') {
    if (!d.uploadUrl) throw new Error('The answer has no uploadUrl');
    console.log(`Uploading to ${new URL(d.uploadUrl).host} (the address itself is not shown: it is the permission)`);
    const started = Date.now();
    await uploadFile(d.uploadUrl, file, {
      onProgress: (n) => bar('Upload  ', n, delivery.size, started),
      onRetry: (e, n, wait) => process.stdout.write(`\n  ${e.message}; asking how much arrived and resuming in ${wait / 1000}s (try ${n})\n`),
    });
    process.stdout.write('\n');
  }
  if (flags['no-follow']) {
    console.log(`Follow it with: node tools/ingest-client/upload.js status ${d.id}`);
    return;
  }
  console.log('Following the delivery (Ctrl+C stops following; the delivery goes on)…');
  const end = await follow(api, d.id, { intervalMs: 5000, onChange: showDelivery });
  if (end.status !== 'checked' && end.status !== 'failed') console.log(`\nStill ${end.status}. Check later: upload.js status ${d.id}`);
}

async function prepare(flags, rest, api, url) {
  const file = rest[0] || pickFile();
  if (!file) { console.log('No file chosen.'); return null; }
  if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
  const bytes = fs.statSync(file).size;
  console.log(`${path.basename(file)}, ${size(bytes)}\n`);
  let last = {};
  try { last = JSON.parse(fs.readFileSync(LAST, 'utf8')); } catch (e) { /* first time */ }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const metadata = flags.metadata ? JSON.parse(fs.readFileSync(flags.metadata, 'utf8')) : await askMetadata(rl, api, last);
    const problems = checkMetadata(metadata);
    if (problems.length) throw new Error('The metadata is not valid: ' + problems.join('; '));
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const externalId = flags['external-id'] || `TEST-${stamp}-${path.parse(file).name}`.slice(0, 100);
    const delivery = { externalId, filename: path.basename(file), size: bytes, metadata };
    console.log('\nAbout to send:\n' + JSON.stringify(delivery, null, 2).replace(/^/gm, '  ') + `\n  to ${url}`);
    if (!flags.metadata && !/^y/i.test(await rl.question('\nUpload? (y/n) '))) { console.log('Not sent.'); return null; }
    try {
      fs.mkdirSync(path.dirname(LAST), { recursive: true });
      fs.writeFileSync(LAST, JSON.stringify({ sport: metadata.sport, league: metadata.league, intention: metadata.intention,
        editor: metadata.editor, rights: metadata.rights }));
    } catch (e) { /* only a convenience */ }
    return { file, delivery };
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  run().catch((e) => { console.error('\n' + e.message); process.exit(1); });
}
