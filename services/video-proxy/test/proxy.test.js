// Tests for the video proxy job. The end-to-end tests make a few short clips with ffmpeg (interlaced
// ProRes in MXF, H.264 at 29.97 with eight mono tracks, ProRes 4444 at 50 fps without audio), serve
// them from a local HTTP server standing in for Drive, and run the real ffmpeg through the relay.
// They are skipped where ffmpeg is not installed. The burnt-in text needs an ffmpeg with drawtext
// (the job's has it); where it is missing, it is left out.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const proxy = require('../src/proxy');
const { run } = require('../src/main');
const { driveRelay, googleApi } = require('../src/google');

const has = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { return null; } };
const FFMPEG = has('ffmpeg', ['-hide_banner', '-filters']);
const DRAWTEXT = Boolean(FFMPEG && /\sdrawtext\s/.test(FFMPEG));

// --- What the proxy is made from ---------------------------------------------------------------

const stream = (o) => Object.assign({ codec_type: 'video', codec_name: 'prores', profile: 'HQ', width: 1920, height: 1080,
  avg_frame_rate: '25/1', r_frame_rate: '25/1', duration: '10.0' }, o);
const audio = (channels) => ({ codec_type: 'audio', channels });

test('the source: frame rate, length, size, codec, and which audio to use', () => {
  const s = proxy.describeSource({ streams: [stream(), audio(2), audio(2)], format: { duration: '10.04' } });
  assert.deepEqual(s.rate, { num: 25, den: 1, fps: 25 });
  assert.equal(s.seconds, 10);
  assert.equal(s.codec, 'prores HQ');
  assert.deepEqual(s.audio, { kind: 'stereo', tracks: [0] });
});

test('audio: a stereo track first, else two mono tracks merged, else one mono, else none', () => {
  const kind = (streams) => proxy.describeSource({ streams: [stream(), ...streams] }).audio;
  assert.deepEqual(kind([audio(1), audio(6)]), { kind: 'stereo', tracks: [1] });
  assert.deepEqual(kind([audio(1), audio(1), audio(1)]), { kind: 'merge', tracks: [0, 1] });
  assert.deepEqual(kind([audio(1)]), { kind: 'mono', tracks: [0] });
  assert.deepEqual(kind([]), { kind: 'none', tracks: [] });
});

test('the frame rate: the average one, else the stream\'s; a cover picture is not the video', () => {
  const s = proxy.describeSource({ streams: [
    stream({ disposition: { attached_pic: 1 }, avg_frame_rate: '0/0', r_frame_rate: '90000/1' }),
    stream({ avg_frame_rate: '0/0', r_frame_rate: '30000/1001' })] });
  assert.equal(s.rate.num, 30000);
  assert.equal(s.rate.den, 1001);
  assert.throws(() => proxy.describeSource({ streams: [audio(2)] }), /no video stream/);
  assert.throws(() => proxy.describeSource({ streams: [stream({ avg_frame_rate: '0/0', r_frame_rate: '0/0' })] }), /frame rate/);
});

test('the duration falls back to the container\'s (MXF)', () => {
  assert.equal(proxy.describeSource({ streams: [stream({ duration: undefined })], format: { duration: '61.5' } }).seconds, 61.5);
});

// --- The ffmpeg command ------------------------------------------------------------------------

const source = (o) => Object.assign({ rate: { num: 25, den: 1, fps: 25 }, seconds: 10, width: 1920, height: 1080,
  codec: 'prores HQ', audio: { kind: 'stereo', tracks: [0] } }, o);
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('the proxy keeps every frame, has a keyframe every second, and is at most 720 lines', () => {
  const args = proxy.proxyArgs('in', 'out.mp4', source(), { fontFile: '/f.ttf' });
  assert.equal(after(args, '-fps_mode'), 'passthrough');
  assert.equal(after(args, '-g'), '25');
  assert.equal(after(args, '-keyint_min'), '25');
  const graph = after(args, '-filter_complex');
  assert.match(graph, /^\[0:v:0\]yadif=mode=send_frame:deint=interlaced,scale=-2:720,format=yuv420p,/);
  assert.equal(args[args.length - 1], 'out.mp4');
  assert.ok(args.includes('+faststart'));
});

test('the burnt-in timecode counts from 00:00:00:00 at the clip\'s rate, beside the frame number', () => {
  const graph = after(proxy.proxyArgs('in', 'o', source({ rate: { num: 30000, den: 1001, fps: 29.97 } }), { fontFile: '/f.ttf' }), '-filter_complex');
  assert.ok(graph.includes("drawtext=fontfile=/f.ttf:timecode='00\\:00\\:00\\:00':timecode_rate=30000/1001:"), graph);
  assert.ok(graph.includes("text='%{n}'"));
  assert.ok(!after(proxy.proxyArgs('in', 'o', source(), { burnIn: false }), '-filter_complex').includes('drawtext'));
});

test('a small clip keeps its size; the keyframe interval follows the frame rate', () => {
  const args = proxy.proxyArgs('in', 'o', source({ height: 576, rate: { num: 50, den: 1, fps: 50 } }));
  assert.match(after(args, '-filter_complex'), /scale=-2:576,/);
  assert.equal(after(args, '-g'), '50');
});

test('audio: merged mono tracks, one track, or none', () => {
  const merged = proxy.proxyArgs('in', 'o', source({ audio: { kind: 'merge', tracks: [0, 1] } }));
  assert.match(after(merged, '-filter_complex'), /;\[0:a:0\]\[0:a:1\]amerge=inputs=2\[a\]$/);
  assert.deepEqual(merged.filter((a, i) => merged[i - 1] === '-map'), ['[v]', '[a]']);
  const stereo = proxy.proxyArgs('in', 'o', source({ audio: { kind: 'stereo', tracks: [2] } }));
  assert.deepEqual(stereo.filter((a, i) => stereo[i - 1] === '-map'), ['[v]', '0:a:2']);
  const none = proxy.proxyArgs('in', 'o', source({ audio: { kind: 'none', tracks: [] } }));
  assert.ok(none.includes('-an'));
  assert.ok(!none.includes('-c:a'));
});

test('progress: ffmpeg\'s out_time in seconds, also across chunk boundaries', () => {
  const times = [];
  const read = proxy.progressReader((t) => times.push(t));
  read('frame=1\nout_time_us=1500');
  read('000\nprogress=continue\nout_time_ms=3000000\n');
  assert.deepEqual(times, [1.5, 3]);
});

// --- The job: status and upload ---------------------------------------------------------------

function fakeApi() {
  const writes = [];
  return {
    writes,
    token: async () => 't',
    writeJson: async (bucket, object, value) => { writes.push({ object, value }); },
    uploadFile: async (bucket, object, file, type) => { writes.push({ object, type, size: fs.statSync(file).size }); },
  };
}
const fixedNow = () => new Date('2026-11-30T10:00:00Z');

test('the job: "working", then the proxy, then "done" with what the player needs', async () => {
  const api = fakeApi();
  const info = { fps: '25/1', frames: 250, start: 0, width: 1280, height: 720, seconds: 10, source: {} };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  const readies = [];
  await run({ fileId: 'F', bucket: 'b', object: 'proxies/F-abc' }, {
    api, now: fixedNow, tmpDir, ready: async (id, text) => readies.push(`${id} ${text}`),
    relay: async () => ({ url: 'http://relay', close: async () => {} }),
    make: async ({ input, output }) => { assert.equal(input, 'http://relay'); fs.writeFileSync(output, 'mp4'); return info; },
  });
  assert.deepEqual(api.writes.map((w) => w.object), ['proxies/F-abc.json', 'proxies/F-abc.mp4', 'proxies/F-abc.json']);
  assert.deepEqual(api.writes[0].value, { state: 'working', percent: 0, updated: '2026-11-30T10:00:00.000Z' });
  assert.equal(api.writes[1].type, 'video/mp4');
  assert.deepEqual(api.writes[2].value, Object.assign({ state: 'done' }, info, { updated: '2026-11-30T10:00:00.000Z' }));
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'the local file is removed');
  assert.deepEqual(readies, ['F Working on it...', 'F Yes'], 'Ready for edit in Video Inbox');
});

test('the job: a failure is written as the status, and the job fails', async () => {
  const api = fakeApi();
  let closed = false;
  const readies = [];
  await assert.rejects(run({ fileId: 'F', bucket: 'b', object: 'o' }, {
    api, now: fixedNow, ready: async (id, text) => readies.push(text),
    relay: async () => ({ url: 'u', close: async () => { closed = true; } }),
    make: async () => { throw new Error('ffmpeg failed (1): Invalid data found'); },
  }), /Invalid data/);
  assert.deepEqual(readies, ['Working on it...', 'Error: ffmpeg failed (1): Invalid data found']);
  assert.deepEqual(api.writes.map((w) => w.value.state), ['working', 'error']);
  assert.equal(api.writes[1].value.message, 'ffmpeg failed (1): Invalid data found');
  assert.ok(closed, 'the relay is closed');
});

test('uploads go to the bucket with the service account\'s token', async () => {
  const calls = [];
  const api = googleApi({ token: async () => 'tok', fetch: async (url, init) => { calls.push({ url, init }); return { ok: true }; } });
  await api.writeJson('bucket', 'proxies/F-abc.json', { state: 'done' });
  assert.equal(calls[0].url, 'https://storage.googleapis.com/upload/storage/v1/b/bucket/o?uploadType=media&name=proxies%2FF-abc.json');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].init.body, '{"state":"done"}');
  const failing = googleApi({ token: async () => 't', fetch: async () => ({ ok: false, status: 403, text: async () => 'denied' }) });
  await assert.rejects(failing.writeJson('b', 'o', {}), /gs:\/\/b\/o failed \(403\): denied/);
});

// --- End to end, with the real ffmpeg ----------------------------------------------------------

/** Serves file with range requests, only to "Bearer good"; counts the requests. */
function fakeDrive(file) {
  const seen = { requests: 0, tokens: new Set() };
  const server = http.createServer((req, res) => {
    seen.requests++;
    seen.tokens.add(req.headers.authorization);
    if (!/^Bearer good/.test(req.headers.authorization || '')) { res.writeHead(401); res.end(); return; }
    const size = fs.statSync(file).size;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' }); fs.createReadStream(file).pipe(res); return; }
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : size - 1;
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' });
    fs.createReadStream(file, { start, end }).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/file`, seen, close: () => new Promise((r) => server.close(r)),
  })));
}

const CLIPS = {
  // 1080i50 ProRes 422 HQ in MXF, with two mono tracks: 50 frames.
  'prores-i50.mxf': ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2',
    '-f', 'lavfi', '-i', 'sine=f=660:d=2', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'prores_ks', '-profile:v', '3',
    '-flags', '+ildct+ilme', '-field_order', 'tt', '-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '1'],
  // H.264 at 29.97 with eight mono tracks: 60 frames.
  'h264-2997.mp4': ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30000/1001:duration=2.002',
    ...[0, 1, 2, 3, 4, 5, 6, 7].flatMap(() => ['-f', 'lavfi', '-i', 'sine=d=2']),
    '-map', '0', ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => ['-map', String(i)]), '-c:v', 'libx264', '-c:a', 'aac', '-ac', '1'],
  // ProRes 4444 at 50 fps, 4K, no audio: 75 frames.
  'prores4444-p50.mov': ['-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=50:duration=1.5', '-c:v', 'prores_ks', '-profile:v', '4'],
};

for (const [name, args] of Object.entries(CLIPS)) {
  test(`end to end: ${name} becomes a playable proxy with exactly the original's frames`, { skip: !FFMPEG && 'ffmpeg is not installed' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-e2e-'));
    const original = path.join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args, original]);
    const count = (file) => Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-print_format', 'json', '-show_entries', 'stream=nb_read_frames,r_frame_rate', file]).toString()).streams[0].nb_read_frames);
    const drive = await fakeDrive(original);
    const api = fakeApi();
    // The job's own upload is replaced; keep the proxy to look at it.
    const kept = path.join(dir, 'proxy.mp4');
    api.uploadFile = async (bucket, object, file) => { fs.copyFileSync(file, kept); api.writes.push({ object }); };
    let tokens = 0;
    api.token = async () => `good-${++tokens}`; // a fresh token on each request
    try {
      const info = await run({ fileId: 'F', bucket: 'b', object: 'p' },
        { api, source: drive.url, tmpDir: dir, make: (o) => proxy.makeProxy(Object.assign(o, { burnIn: DRAWTEXT })) });
      assert.equal(info.frames, count(original), 'the same number of frames');
      assert.equal(count(kept), info.frames);
      assert.ok(info.height <= 720);
      const made = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', kept]).toString()).streams;
      const v = made.find((s) => s.codec_type === 'video');
      assert.equal(v.codec_name, 'h264');
      assert.equal(v.pix_fmt, 'yuv420p');
      assert.equal(v.r_frame_rate, info.fps);
      const a = made.filter((s) => s.codec_type === 'audio');
      assert.deepEqual(a.map((s) => s.channels), name.includes('4444') ? [] : [2]);
      assert.ok(drive.seen.tokens.size > 1, 'each request to Drive gets a fresh token');
      assert.equal(api.writes[api.writes.length - 1].value.state, 'done');
    } finally {
      await drive.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the relay passes Drive\'s errors on, so ffmpeg fails with them', { skip: !FFMPEG && 'ffmpeg is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-e2e-'));
  const drive = await fakeDrive(__filename);
  const relay = await driveRelay({ source: drive.url, token: async () => 'bad' });
  try {
    await assert.rejects(proxy.makeProxy({ input: relay.url, output: path.join(dir, 'o.mp4') }), /ffprobe failed/);
  } finally {
    await relay.close();
    await drive.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ready for edit is written to the clip\'s row by header; a clip not in the tab, or a failing write, does not stop the job', async () => {
  const { readyWriter } = require('../src/main');
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, body: init.body });
    if (url.includes(':batchGet')) {
      return { ok: true, json: async () => ({ valueRanges: [{ values: [['Drive file ID', 'Name', 'Probe status', 'Ready for edit']] },
        { values: [['Drive file ID'], ['a'], ['F']] }] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  const ready = readyWriter(googleApi({ token: async () => 't', fetch: fetchFn }), { spreadsheetId: 'S', sheetName: 'Video Inbox' });
  await ready('F', 'Yes');
  assert.deepEqual(JSON.parse(calls[1].body).data, [{ range: "'Video Inbox'!D3", values: [['Yes']] }]);
  calls.length = 0;
  await ready('gone', 'Yes');
  assert.equal(calls.length, 1, 'only looked up');
  const broken = readyWriter(googleApi({ token: async () => 't', fetch: async () => ({ ok: false, status: 403, text: async () => 'no' }) }),
    { spreadsheetId: 'S', sheetName: 'Video Inbox' });
  await broken('F', 'Yes'); // no throw
  await readyWriter(null, null)('F', 'Yes'); // no sheet: nothing
});
