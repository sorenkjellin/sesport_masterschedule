// Tests for converting (convert.js, and trim in main.js with a target). The end-to-end tests make
// short clips with ffmpeg, convert them with the real ffmpeg through the relay from a local
// stand-in for Drive, and check what came out with ffprobe. Skipped without ffmpeg.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const convert = require('../src/convert');
const { trim } = require('../src/main');

const has = (cmd, args) => { try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { return null; } };
const FFMPEG = has('ffmpeg', ['-hide_banner', '-encoders']);
const CAN = Boolean(FFMPEG && /prores_ks/.test(FFMPEG) && /libx264/.test(FFMPEG));

const source = (o) => Object.assign({ codec: 'h264', profile: 'High', pixFmt: 'yuv420p', fieldOrder: 'progressive', bitrate: 17e6,
  rate: { num: 30000, den: 1001, fps: 30000 / 1001 }, timecode: '', audio: ['aac'], audioChannels: [2], width: 1920, height: 1080,
  colorTransfer: 'bt709', rotation: 0 }, o);
const PRORES_HQ = { codec: 'prores', prores: 3, pixFmt: 'yuv422p10le' };
const target = (o) => Object.assign({ video: PRORES_HQ, width: null, height: null, scan: null, audio: null, container: 'mov',
  label: 'ProRes 422 HQ, .mov' }, o);
const after = (args, flag) => args[args.indexOf(flag) + 1];

// --- The ffmpeg command ------------------------------------------------------------------------

test('to ProRes: the encoder and flavour, the pixel format, the kept frames, a .mov', () => {
  const args = convert.convertArgs('in.mp4', 'out.mov', source(), { inFrame: 30, outFrame: 89, target: target() });
  assert.equal(after(args, '-c:v'), 'prores_ks');
  assert.equal(after(args, '-profile:v'), '3');
  assert.equal(after(args, '-filter_complex'), '[0:v:0]format=yuv422p10le[v]');
  assert.equal(after(args, '-frames:v'), '60');
  assert.equal(after(args, '-ss'), (30 / (30000 / 1001)).toFixed(6));
  assert.equal(after(args, '-f'), 'mov');
  assert.equal(after(args, '-c:a:0'), 'copy', 'AAC kept in .mov');
});

test('to H.264: bitrate, profile, a GOP of two seconds; PCM becomes AAC in .mp4', () => {
  const args = convert.convertArgs('in.mov', 'out.mp4', source({ codec: 'prores', audio: ['pcm_s24le'], audioChannels: [2] }),
    { inFrame: 0, outFrame: 9, target: target({ video: { codec: 'h264', profile: 'high', pixFmt: 'yuv420p', kbit: 20000, maxKbit: 25000 },
      container: 'mp4' }) });
  assert.equal(after(args, '-c:v'), 'libx264');
  assert.equal(after(args, '-b:v'), '20000k');
  assert.equal(after(args, '-maxrate'), '25000k');
  assert.equal(after(args, '-g'), '60');
  assert.equal(after(args, '-profile:v'), 'high');
  assert.equal(after(args, '-c:a:0'), 'aac');
});

test('scaling, deinterlacing, and progressive frames flagged as interlaced', () => {
  const i50 = source({ codec: 'prores', fieldOrder: 'tt', rate: { num: 25, den: 1, fps: 25 } });
  assert.deepEqual(convert.videoFilters(i50, target({ scan: 'progressive', width: 1280, height: 720 })),
    ['bwdif=mode=send_frame:parity=auto:deint=all', 'scale=1280:720:flags=lanczos', 'setsar=1', 'format=yuv422p10le']);
  assert.deepEqual(convert.videoFilters(i50, target({ width: 1280, height: 720 })),
    ['scale=1280:720:flags=lanczos:interl=1', 'setsar=1', 'format=yuv422p10le'], 'kept interlaced: fields scaled apart');
  const args = convert.convertArgs('i', 'o', i50, { inFrame: 0, outFrame: 9, target: target() });
  assert.equal(after(args, '-flags'), '+ildct', 'interlaced ProRes stays interlaced');
  assert.equal(after(args, '-field_order'), 'tt');
  const flagged = convert.convertArgs('i', 'o', source(), { inFrame: 0, outFrame: 9, target: target({ scan: 'bff' }) });
  assert.match(after(flagged, '-filter_complex'), /setfield=bff/);
  assert.equal(after(flagged, '-field_order'), 'bb');
});

test('audio: the first two channels as stereo, as mono tracks with silence after, or none', () => {
  const eight = convert.audioArgs(source({ audio: ['pcm_s24le', 'pcm_s24le'], audioChannels: [1, 1] }), target({ audio: [1, 1, 1, 1, 1, 1, 1, 1] }), 1);
  assert.match(eight.filter, /^\[0:a:0\]\[0:a:1\]amerge=inputs=2\[all\];\[all\]aresample=48000,pan=stereo\|c0=c0\|c1=c1\[pair\]/);
  assert.match(eight.filter, /\[p0\]pan=mono\|c0=c0\[a0\]/);
  assert.match(eight.filter, /\[p1\]pan=mono\|c0=c1\[a1\]/);
  assert.match(eight.filter, /\[p7\]pan=mono\|c0=0\*c0\[a7\]/);
  assert.equal(eight.args.filter((a) => a === '-map').length, 8);
  const mono = convert.audioArgs(source({ audioChannels: [1] }), target({ audio: [2] }), 1);
  assert.match(mono.filter, /pan=stereo\|c0=c0\|c1=c0\[pair\]/, 'a mono clip on both sides');
  const down = convert.audioArgs(source(), target({ audio: [1] }), 1);
  assert.match(down.filter, /pan=mono\|c0=0\.5\*c0\+0\.5\*c1/);
  assert.deepEqual(convert.audioArgs(source(), target({ audio: [] }), 1).args, ['-an']);
  const silent = convert.convertArgs('i', 'o', source({ audio: [], audioChannels: [] }), { inFrame: 0, outFrame: 9, target: target({ audio: [2] }) });
  assert.ok(silent.join(' ').includes('-f lavfi -i anullsrc=r=48000:cl=stereo'), 'silence when the clip has no sound');
  assert.match(after(silent, '-filter_complex'), /\[1:a\]anull\[all\]/);
});

test('copying the video: only the container (and audio) change; a cut off a keyframe is re-encoded', () => {
  const args = convert.convertArgs('i', 'o', source({ codec: 'prores' }), { inFrame: 10, outFrame: 19, target: target({ video: 'copy' }) });
  assert.equal(after(args, '-c:v'), 'copy');
  assert.ok(!args.includes('-filter_complex'));
  const h264 = convert.convertArgs('i', 'o', source(), { inFrame: 10, outFrame: 19, target: target({ video: 'copy' }) });
  assert.equal(after(h264, '-c:v'), 'libx264');
});

test('HDR and portrait clips are refused for now; copying is always fine', () => {
  assert.match(convert.unsupported(source({ colorTransfer: 'arib-std-b67' }), target()), /HDR/);
  assert.match(convert.unsupported(source({ rotation: -90 }), target()), /Stående/);
  assert.equal(convert.unsupported(source({ colorTransfer: 'smpte2084' }), target({ video: 'copy' })), '');
  assert.equal(convert.unsupported(source(), target()), '');
});

// --- The job, end to end ----------------------------------------------------------------------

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

function fakeApi(files, dir) {
  const writes = [];
  const uploads = [];
  return {
    writes, uploads,
    token: async () => 't',
    writeJson: async (bucket, object, value) => { writes.push({ object, value }); },
    uploadFile: async (bucket, object) => { writes.push({ object }); },
    getFile: async (id) => JSON.parse(JSON.stringify(files[id])),
    freeName: async (parent, name) => name,
    createFile: async ({ parent, name, body, size, contentType, description }) => {
      const kept = path.join(dir, `uploaded-${uploads.length}`);
      fs.writeFileSync(kept, Buffer.from(await new Response(body).arrayBuffer()));
      assert.equal(fs.statSync(kept).size, size);
      uploads.push({ parent, name, kept, contentType, description });
      return { id: 'NEW' + uploads.length, name, md5Checksum: 'new-md5-' + uploads.length };
    },
  };
}

const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-print_format', 'json', '-show_streams', file]).toString()).streams;
const frameHashes = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'])
  .toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop().trim());

/** Makes a clip with ffmpeg args, converts it with target (in and out frames), and gives what came out. */
async function convertClip(name, makeArgs, { inFrame, outFrame, trimmed = true, target: t, mimeType }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-e2e-'));
  const original = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...makeArgs, original]);
  const drive = await fakeDrive(original);
  const files = { F: { id: 'F', name, mimeType, md5Checksum: 'm1', parents: ['INBOX'] } };
  const api = fakeApi(files, dir);
  try {
    const done = await trim({ fileId: 'F', bucket: 'b', object: 'trims/F', inFrame, outFrame, trimmed, expectedMd5: 'm1', requestedBy: 'a@b', target: t },
      { api, source: drive.url, tmpDir: dir, make: async () => { throw new Error('no proxy in this test'); },
        now: () => new Date('2026-12-02T12:00:00Z') });
    return { dir, original, done, files, api, up: api.uploads[0], close: () => { drive.close(); } };
  } catch (e) {
    await drive.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

test('end to end: an H.264 phone-like .mp4 becomes ProRes 422 HQ 1920×1080 in a .mov, with 8 mono tracks', { skip: !CAN && 'ffmpeg with prores_ks and libx264 is not installed' }, async () => {
  const r = await convertClip('phone.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=d=2',
    '-c:v', 'libx264', '-c:a', 'aac', '-ac', '2'], { inFrame: 5, outFrame: 44, mimeType: 'video/mp4',
    target: target({ width: 1920, height: 1080, audio: [1, 1, 1, 1, 1, 1, 1, 1] }) });
  try {
    assert.deepEqual(r.done, { state: 'done', action: 'convert', id: 'NEW1', name: 'phone-TRIM-TRANSCODE.mov', frames: 40, seconds: 1 });
    assert.equal(r.up.contentType, 'video/quicktime');
    assert.equal(r.up.parent, 'INBOX');
    assert.equal(r.up.description, 'phone.mp4, trimmad till bild 5–44 och konverterad till ProRes 422 HQ, .mov, av a@b 2026-12-02 12:00 UTC.');
    const streams = probe(r.up.kept);
    const v = streams.find((s) => s.codec_type === 'video');
    assert.equal(v.codec_name, 'prores');
    assert.equal(v.profile, 'HQ');
    assert.equal(`${v.width}x${v.height}`, '1920x1080');
    assert.equal(Number(v.nb_read_frames), 40);
    const audio = streams.filter((s) => s.codec_type === 'audio');
    assert.equal(audio.length, 8);
    assert.ok(audio.every((a) => a.codec_name === 'pcm_s24le' && a.channels === 1 && a.sample_rate === '48000'));
    assert.equal(r.files.F.name, 'phone.mp4', 'the original keeps its name');
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('end to end: interlaced ProRes in MXF to H.264 High in .mp4, deinterlaced, two mono tracks to stereo AAC', { skip: !CAN && 'ffmpeg with prores_ks and libx264 is not installed' }, async () => {
  const r = await convertClip('i50.mxf', ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2',
    '-f', 'lavfi', '-i', 'sine=f=660:d=2', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'prores_ks', '-profile:v', '3',
    '-flags', '+ildct+ilme', '-field_order', 'tt', '-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '1'],
  { inFrame: 0, outFrame: 49, trimmed: false, mimeType: 'application/mxf', target: target({ scan: 'progressive', audio: [2], container: 'mp4',
    video: { codec: 'h264', profile: 'high', pixFmt: 'yuv420p', kbit: 15000, maxKbit: 20000 }, label: 'H.264 High, .mp4' }) });
  try {
    assert.equal(r.done.name, 'i50-TRANSCODE.mp4', 'the whole clip: not -TRIM');
    assert.equal(r.up.contentType, 'video/mp4');
    const streams = probe(r.up.kept);
    const v = streams.find((s) => s.codec_type === 'video');
    assert.equal(v.codec_name, 'h264');
    assert.equal(v.profile, 'High');
    assert.equal(Number(v.nb_read_frames), 50);
    assert.ok(!['tt', 'bb', 'tb', 'bt'].includes(v.field_order), `progressive, not ${v.field_order}`);
    const audio = streams.filter((s) => s.codec_type === 'audio');
    assert.deepEqual(audio.map((a) => [a.codec_name, a.channels]), [['aac', 2]]);
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('end to end: an MXF becomes a .mov without re-encoding (the same frames)', { skip: !CAN && 'ffmpeg with prores_ks is not installed' }, async () => {
  const r = await convertClip('clip.mxf', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=d=2',
    '-c:v', 'prores_ks', '-profile:v', '2', '-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '1'],
  { inFrame: 0, outFrame: 49, trimmed: false, mimeType: 'application/mxf', target: target({ video: 'copy', label: 'samma innehåll, .mov' }) });
  try {
    assert.deepEqual(frameHashes(r.up.kept), frameHashes(r.original), 'every frame unchanged');
    assert.equal(r.done.name, 'clip-TRANSCODE.mov');
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('end to end: a clip without sound gets silent stereo when the profile wants it', { skip: !CAN && 'ffmpeg with prores_ks is not installed' }, async () => {
  const r = await convertClip('mute.mov', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-c:v', 'libx264'],
    { inFrame: 0, outFrame: 49, trimmed: false, mimeType: 'video/quicktime', target: target({ audio: [2] }) });
  try {
    assert.equal(r.done.name, 'mute-TRANSCODE.mov');
    const audio = probe(r.up.kept).filter((s) => s.codec_type === 'audio');
    assert.deepEqual(audio.map((a) => [a.codec_name, a.channels]), [['pcm_s24le', 2]]);
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('a trim of an MXF writes a .mov', { skip: !CAN && 'ffmpeg with prores_ks is not installed' }, async () => {
  const r = await convertClip('cut.mxf', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-c:v', 'prores_ks', '-profile:v', '2'],
    { inFrame: 10, outFrame: 29, mimeType: 'application/mxf', target: null });
  try {
    assert.equal(r.done.action, 'trim');
    assert.equal(r.done.name, 'cut-TRIM.mov');
    assert.equal(r.up.contentType, 'video/quicktime');
    assert.deepEqual(frameHashes(r.up.kept), frameHashes(r.original).slice(10, 30));
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

// --- A new frame rate (whole frames repeated or dropped) -----------------------------------------

test('a new frame rate: the fps filter, the frames that last as long, the GOP and timecode at the new rate', () => {
  const film = source({ rate: { num: 24000, den: 1001, fps: 24000 / 1001 }, timecode: '10:00:00:12' });
  const t = target({ video: { codec: 'h264', profile: 'high', pixFmt: 'yuv420p', kbit: 15000, maxKbit: 22500 }, container: 'mp4', fps: '50' });
  const args = convert.convertArgs('in.mp4', 'out.mp4', film, { inFrame: 0, outFrame: 239, target: t });
  assert.match(after(args, '-filter_complex'), /\[0:v:0\]fps=50,format=yuv420p\[v\]/);
  assert.equal(after(args, '-frames:v'), '500', '240 frames of 23.976 (10.01 s) last as long as 500 of 50');
  assert.equal(after(args, '-t'), '10.010000', 'the same length');
  assert.equal(after(args, '-g'), '100', 'two seconds at 50');
  assert.equal(after(args, '-timecode'), '10:00:00:25');
  assert.equal(convert.framesWritten(240, 24000 / 1001, t), 500);
  assert.equal(convert.framesWritten(240, 25, target()), 240, 'no new rate: the kept frames');
  assert.equal(convert.retime('01:00:00:23', 24, 50), '01:00:00:47');
  assert.equal(convert.retime('01:00:00:29', 30, 25), '01:00:00:24');
  assert.equal(convert.retime('', 24, 50), '');
  assert.equal(convert.unsupported(source({ fieldOrder: 'tt' }), t), 'Bildfrekvensen kan inte ändras på sammanflätade klipp än.');
  assert.equal(convert.unsupported(film, Object.assign({}, t, { scan: 'tff' })), 'Bildfrekvensen kan inte ändras på sammanflätade klipp än.');
  assert.equal(convert.unsupported(film, t), '');
});

test('end to end: 23.976 H.264 becomes 50p H.264, the same length, frames repeated', { skip: !CAN && 'ffmpeg with libx264 is not installed' }, async () => {
  const r = await convertClip('Krantz.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24000/1001:duration=3', '-f', 'lavfi', '-i', 'sine=d=3',
    '-c:v', 'libx264', '-c:a', 'aac', '-ac', '2'], { inFrame: 0, outFrame: 71, trimmed: false, mimeType: 'video/mp4',
    target: target({ video: { codec: 'h264', profile: 'high', pixFmt: 'yuv420p', kbit: 2000, maxKbit: 3000 }, container: 'mp4', fps: '50',
      label: 'H.264 High, .mp4' }) });
  try {
    assert.equal(r.done.name, 'Krantz-TRANSCODE.mp4');
    assert.equal(r.done.frames, 150, '72 frames of 23.976 (3.003 s) as 50p');
    const v = probe(r.up.kept).find((s) => s.codec_type === 'video');
    assert.equal(v.r_frame_rate, '50/1');
    assert.equal(Number(v.nb_read_frames), 150);
  } finally {
    r.close();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
