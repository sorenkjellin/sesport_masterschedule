// Tests for trimming (trim.js, and trim and undo in main.js). The end-to-end tests make short clips
// with ffmpeg, trim them with the real ffmpeg read through the relay from a local stand-in for
// Drive, and check the frames: a ProRes cut must hold exactly the original's frames, byte for byte;
// an H.264 cut must hold the right frames (by PSNR against the original's). Skipped without ffmpeg.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const trimLib = require('../src/trim');
const { trim, proxyObject, madeName, inherited } = require('../src/main');
const { googleApi } = require('../src/google');

const has = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { return null; } };
const FFMPEG = has('ffmpeg', ['-hide_banner', '-filters']);
const DRAWTEXT = Boolean(FFMPEG && /\sdrawtext\s/.test(FFMPEG));

// --- The ffmpeg command ------------------------------------------------------------------------

const source = (o) => Object.assign({ codec: 'prores', profile: 'HQ', pixFmt: 'yuv422p10le', fieldOrder: 'progressive',
  bitrate: 150e6, rate: { num: 25, den: 1, fps: 25 }, timecode: '', audio: ['pcm_s24le', 'pcm_s24le'] }, o);
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('ProRes is cut without re-encoding: from the in frame, exactly the kept frames, PCM written again', () => {
  const args = trimLib.trimArgs('in.mov', 'out.mov', source(), { inFrame: 20, outFrame: 69, format: 'mov' });
  assert.equal(after(args, '-ss'), '0.800000');
  assert.equal(after(args, '-frames:v'), '50');
  assert.equal(after(args, '-t'), '2.000000');
  assert.equal(after(args, '-c:v'), 'copy');
  assert.equal(after(args, '-c:a:0'), 'pcm_s24le');
  assert.equal(after(args, '-c:a:1'), 'pcm_s24le');
  assert.equal(after(args, '-f'), 'mov');
  assert.ok(!args.includes('-reconnect'), 'no reconnecting for a local file');
});

test('H.264 and H.265 are re-encoded like the original; other audio is copied', () => {
  const h264 = trimLib.trimArgs('http://relay/x', 'o.mp4', source({ codec: 'h264', profile: 'High', pixFmt: 'yuv420p', fieldOrder: 'tt',
    bitrate: 8e6, audio: ['aac'] }), { inFrame: 0, outFrame: 9, format: 'mp4' });
  assert.equal(after(h264, '-c:v'), 'libx264');
  assert.equal(after(h264, '-profile:v'), 'high');
  assert.equal(after(h264, '-b:v'), '8000k');
  assert.equal(after(h264, '-flags'), '+ildct+ilme');
  assert.equal(after(h264, '-x264-params'), 'tff=1');
  assert.equal(after(h264, '-c:a:0'), 'copy');
  assert.ok(h264.includes('-reconnect'), 'reading from Drive');
  const hevc = trimLib.trimArgs('i', 'o.mp4', source({ codec: 'hevc', profile: 'Main 10', pixFmt: 'yuv420p10le', audio: [] }),
    { inFrame: 0, outFrame: 9, format: 'mp4' });
  assert.equal(after(hevc, '-c:v'), 'libx265');
  assert.equal(after(hevc, '-profile:v'), 'main10');
  assert.equal(after(hevc, '-tag:v'), 'hvc1');
  assert.throws(() => trimLib.trimArgs('i', 'o', source({ codec: 'mpeg2video' }), { inFrame: 0, outFrame: 9, format: 'mxf' }),
    /trimming mpeg2video is not supported yet/);
});

test('the start timecode moves with the in point; drop frame is left alone', () => {
  assert.equal(trimLib.addFrames('10:00:00:00', 20, 25), '10:00:00:20');
  assert.equal(trimLib.addFrames('00:59:59:24', 1, 25), '01:00:00:00');
  assert.equal(trimLib.addFrames('23:59:59:29', 2, 30), '00:00:00:01');
  assert.equal(trimLib.addFrames('01:00:00;00', 5, 30), '');
  assert.equal(trimLib.addFrames('', 5, 25), '');
  const args = trimLib.trimArgs('i', 'o', source({ timecode: '10:00:00:00' }), { inFrame: 1500, outFrame: 1600, format: 'mov' });
  assert.equal(after(args, '-timecode'), '10:01:00:00');
});

test('the container comes from the file\'s extension', () => {
  assert.deepEqual(trimLib.formatOf('Mål.MOV'), { format: 'mov', ext: '.mov' });
  assert.deepEqual(trimLib.formatOf('a.mxf'), { format: 'mov', ext: '.mov' }, 'nothing writes MXF');
  assert.deepEqual(trimLib.formatOf('a.m4v'), { format: 'mp4', ext: '.m4v' });
  assert.throws(() => trimLib.formatOf('a.avi'), /\.avi is not supported/);
  assert.throws(() => trimLib.trimArgs('i', 'o', source(), { inFrame: 10, outFrame: 9, format: 'mov' }), /no frames/);
});

// --- The job, end to end ----------------------------------------------------------------------

/** Serves file with range requests (any token). */
function fakeDrive(file) {
  const server = http.createServer((req, res) => {
    const size = fs.statSync(file).size;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' }); fs.createReadStream(file).pipe(res); return; }
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : size - 1;
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' });
    fs.createReadStream(file, { start, end }).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/file`, close: () => new Promise((r) => server.close(r)),
  })));
}

/** A Drive and bucket stand-in: files[id] = { name, md5Checksum, parents }; taken: names already in the folder. */
function fakeApi(files, dir, taken = []) {
  const writes = [];
  const uploads = [];
  const api = {
    writes, uploads,
    token: async () => 't',
    writeJson: async (bucket, object, value) => { writes.push({ object, value }); },
    uploadFile: async (bucket, object) => { writes.push({ object }); },
    getFile: async (id) => JSON.parse(JSON.stringify(files[id])),
    freeName: async (parent, name) => {
      let n = 1;
      const m = /^(.*?)(\.[^.]+)?$/.exec(name);
      while (taken.includes(n === 1 ? name : `${m[1]}-${n}${m[2] || ''}`)) n++;
      return n === 1 ? name : `${m[1]}-${n}${m[2] || ''}`;
    },
    createFile: async ({ parent, name, body, size, contentType, description, properties }) => {
      const kept = path.join(dir, `uploaded-${uploads.length}${path.extname(name)}`);
      fs.writeFileSync(kept, Buffer.from(await new Response(body).arrayBuffer()));
      assert.equal(fs.statSync(kept).size, size, 'the size given is the size sent');
      const id = 'NEW' + (uploads.length + 1);
      uploads.push({ id, parent, name, kept, contentType, description, properties });
      return { id, name, md5Checksum: 'new-md5-' + uploads.length };
    },
  };
  return api;
}

const frameHashes = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'])
  .toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop().trim());

test('end to end: a ProRes clip is trimmed into a new clip of exactly its frames 20–69, with its proxy; the original is untouched', { skip: !FFMPEG && 'ffmpeg is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-e2e-'));
  const original = path.join(dir, 'clip.mov');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=4',
    '-f', 'lavfi', '-i', 'sine=d=4:r=48000', '-c:v', 'prores_ks', '-profile:v', '3', '-c:a', 'pcm_s24le',
    '-timecode', '10:00:00:00', original]);
  const before = fs.readFileSync(original);
  const drive = await fakeDrive(original);
  const files = { F: { id: 'F', name: 'Mål.mov', mimeType: 'video/quicktime', md5Checksum: 'm1', parents: ['INBOX'],
    description: 'Hela matchen.', properties: { 'sesport.intention': 'Editorial stories', 'sesport.duration': '4', 'sesport.delivery': 'dlv_1',
      'sesport.supplier': 'Sportway', 'sesport.title': 'Morgondagens Stjärnor', 'sesport.rightsTo': '2027-05-31' } } };
  const api = fakeApi(files, dir, ['Mål-TRIM.mov']);
  try {
    const done = await trim({ fileId: 'F', bucket: 'b', object: 'trims/F', inFrame: 20, outFrame: 69, expectedMd5: 'm1', requestedBy: 'a@b' },
      { api, source: drive.url, tmpDir: dir, make: (o) => require('../src/proxy').makeProxy(Object.assign(o, { burnIn: DRAWTEXT })),
        now: () => new Date('2026-11-30T12:00:00Z') });
    assert.deepEqual(done, { state: 'done', action: 'trim', id: 'NEW1', name: 'Mål-TRIM-2.mov', frames: 50, seconds: 2 });
    const up = api.uploads[0];
    assert.equal(up.parent, 'INBOX', 'next to the original');
    assert.equal(up.name, 'Mål-TRIM-2.mov', 'the folder had Mål-TRIM.mov already');
    assert.equal(up.contentType, 'video/quicktime');
    assert.equal(up.description, 'Hela matchen.\n\nMål.mov, trimmad till bild 20–69, av a@b 2026-11-30 12:00 UTC.',
      'the supplier\'s description, then what was done');
    assert.deepEqual(up.properties, { 'sesport.intention': 'Editorial stories', 'sesport.delivery': 'dlv_1', 'sesport.supplier': 'Sportway',
      'sesport.title': 'Morgondagens Stjärnor', 'sesport.rightsTo': '2027-05-31', 'sesport.copyOf': 'F' },
      'its intention and delivery, and which file it is a copy of; not its probe results');
    assert.deepEqual(frameHashes(up.kept), frameHashes(original).slice(20, 70), 'exactly frames 20–69, unchanged');
    assert.ok(fs.readFileSync(original).equals(before), 'the original is as it was');
    const tc = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', up.kept]).toString())
      .streams.find((s) => s.codec_type === 'video').tags.timecode;
    assert.equal(tc, '10:00:00:20');
    const objects = api.writes.map((w) => w.object + (w.value ? ' ' + w.value.state + (w.value.step ? '/' + w.value.step : '') : ''))
      .filter((o, i, all) => o !== all[i - 1]); // progress repeats a step
    assert.deepEqual(objects, ['trims/F.json working/trim', 'trims/F.json working/upload', 'trims/F.json working/proxy',
      `${proxyObject('NEW1', 'new-md5-1')}.mp4`, `${proxyObject('NEW1', 'new-md5-1')}.json done`, 'trims/F.json done']);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /^trim-/.test(f)), [], 'the local files are removed');
  } finally {
    await drive.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the new clip\'s name says what was done, with the container\'s extension', () => {
  assert.equal(madeName('Elitloppet_Prores.mov', { trimmed: true }, '.mov'), 'Elitloppet_Prores-TRIM.mov');
  assert.equal(madeName('Elitloppet_Prores.mov', { converted: true }, '.mp4'), 'Elitloppet_Prores-TRANSCODE.mp4');
  assert.equal(madeName('Elitloppet_Prores.mov', { trimmed: true, converted: true }, '.mp4'), 'Elitloppet_Prores-TRIM-TRANSCODE.mp4');
  assert.equal(madeName('a.b.mxf', { trimmed: true }, '.mov'), 'a.b-TRIM.mov');
});

test('end to end: an H.264 clip at 29.97 is re-encoded to exactly the picked frames', { skip: !FFMPEG && 'ffmpeg is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-e2e-'));
  const original = path.join(dir, 'clip.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30000/1001:duration=4',
    '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-profile:v', 'high', '-g', '60', '-c:a', 'aac', original]);
  const drive = await fakeDrive(original);
  const files = { F: { id: 'F', name: 'clip.mp4', md5Checksum: 'm1', parents: ['P'] } };
  const api = fakeApi(files, dir);
  try {
    await trim({ fileId: 'F', bucket: 'b', object: 'trims/F', inFrame: 37, outFrame: 81, expectedMd5: 'm1' },
      { api, source: drive.url, tmpDir: dir, make: async () => { throw new Error('no proxy in this test'); } });
    const out = api.uploads[0].kept;
    // The average PSNR of the trimmed clip against the original's frames from 37 + offset.
    const average = (offset) => {
      const r = require('node:child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', original, '-i', out, '-lavfi',
        `[0:v]trim=start_frame=${37 + offset}:end_frame=${82 + offset},setpts=PTS-STARTPTS[a];[1:v]setpts=PTS-STARTPTS[b];[a][b]psnr`,
        '-f', 'null', '-']);
      return Number((/average:([\d.]+|inf)/.exec(r.stderr.toString()) || [])[1]);
    };
    const right = average(0);
    assert.ok(right > 30, `the picked frames (PSNR ${right})`);
    assert.ok(average(1) < right - 5 && average(-1) < right - 5, 'not the frames beside them');
    const count = Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-print_format', 'json',
      '-show_entries', 'stream=nb_read_frames,profile,codec_name', out]).toString()).streams[0].nb_read_frames);
    assert.equal(count, 45);
    assert.equal(api.writes[api.writes.length - 1].value.state, 'done', 'a proxy that fails does not fail the trim');
  } finally {
    await drive.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file changed since it was opened is not trimmed, and the reason is the status', async () => {
  const api = fakeApi({ F: { id: 'F', name: 'a.mov', md5Checksum: 'other', parents: ['P'] } }, os.tmpdir());
  await assert.rejects(trim({ fileId: 'F', bucket: 'b', object: 'trims/F', inFrame: 0, outFrame: 9, expectedMd5: 'm1' },
    { api, relay: async () => { throw new Error('must not read the file'); } }), /har ändrats/);
  const last = api.writes[api.writes.length - 1].value;
  assert.equal(last.state, 'error');
  assert.equal(last.refused, true);
  assert.equal(api.uploads.length, 0);
});

// --- Saving a new clip in Drive ---------------------------------------------------------------

test('a new clip: a resumable upload into the folder with its name, then the content with its length; a free name found', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = [];
    req.on('data', (d) => body.push(d));
    req.on('end', () => {
      body = Buffer.concat(body);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method === 'POST') {
        res.writeHead(200, { location: `http://127.0.0.1:${server.address().port}/session/1` });
        res.end();
      } else if (req.method === 'GET') {
        const q = new URL(req.url, 'http://x').searchParams.get('q');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ files: /name = 'a\\'b-TRIM\.mov'/.test(q) ? [{ id: 'x' }] : [] }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'N', name: 'a.mov', md5Checksum: 'abc' }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const fetchFn = (url, init) => fetch(String(url).replace('https://www.googleapis.com', base), init);
  const api = googleApi({ token: async () => 'tok', fetch: fetchFn });
  try {
    assert.equal(await api.freeName('P', "a'b-TRIM.mov"), "a'b-TRIM-2.mov", 'the first name is taken');
    assert.match(seen[0].url, /^\/drive\/v3\/files\?supportsAllDrives=true/, 'the list, not files/');
    const r = await api.createFile({ parent: 'P', name: 'a.mov', body: new Blob(['hello world']), size: 11, contentType: 'video/quicktime',
      description: 'd', properties: { 'sesport.intention': 'Graphics' } });
    assert.deepEqual(r, { id: 'N', name: 'a.mov', md5Checksum: 'abc' });
    const [start, put] = seen.slice(2);
    assert.equal(start.method, 'POST');
    assert.match(start.url, /^\/upload\/drive\/v3\/files\?uploadType=resumable&supportsAllDrives=true&fields=/);
    assert.equal(start.headers.authorization, 'Bearer tok');
    assert.equal(start.headers['x-upload-content-length'], '11');
    assert.deepEqual(JSON.parse(start.body), { name: 'a.mov', parents: ['P'], mimeType: 'video/quicktime', description: 'd',
      properties: { 'sesport.intention': 'Graphics' } });
    assert.equal(put.method, 'PUT');
    assert.equal(put.headers['content-length'], '11');
    assert.equal(put.body.toString(), 'hello world');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a new clip takes over the intention and the delivery; a copy of a copy points to the first delivered file', () => {
  assert.deepEqual(inherited({ id: 'HAND', properties: { 'sesport.intention': 'Graphics', 'sesport.codec': 'ProRes' } }),
    { 'sesport.intention': 'Graphics' }, 'not delivered: no copyOf');
  assert.deepEqual(inherited({ id: 'ORIG', properties: { 'sesport.delivery': 'dlv_1', 'sesport.title': 'T' } }),
    { 'sesport.delivery': 'dlv_1', 'sesport.title': 'T', 'sesport.copyOf': 'ORIG' });
  assert.deepEqual(inherited({ id: 'COPY1', properties: { 'sesport.delivery': 'dlv_1', 'sesport.copyOf': 'ORIG' } }),
    { 'sesport.delivery': 'dlv_1', 'sesport.copyOf': 'ORIG' });
  assert.deepEqual(inherited({ id: 'X' }), {});
});
