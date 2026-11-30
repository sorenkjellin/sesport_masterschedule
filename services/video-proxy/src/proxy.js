// Makes a proxy of a video: a small H.264 MP4 that a browser can play, with exactly the frames of
// the original, so that a frame in the proxy is the same frame in the original. The Asset
// Manager's player (apps/video-assets/src/player.js) shows it; trimming (later) cuts the original
// at the frames picked in the proxy.
//
// - The same frames: the frame rate is kept and no frame is dropped or added (-fps_mode
//   passthrough). Interlaced frames are deinterlaced to one frame each (yadif send_frame).
// - The timecode from the clip's first frame (00:00:00:00) and the frame number are burnt in, so
//   the picture says which frame it is.
// - A keyframe every second, so seeking and stepping stay quick.
// - At most 720 lines, about 2.5 Mbit/s, stereo AAC: about 1 GB per hour.
//
// The commands run through `run`, which the tests replace.
'use strict';
const { spawn } = require('node:child_process');

const MAX_HEIGHT = 720;

/** "30000/1001" -> { num: 30000, den: 1001, fps: 29.97… }; null when unknown. */
function rate(ratio) {
  const [num, den] = String(ratio || '').split('/').map(Number);
  if (!(num > 0) || !(den > 0)) return null;
  return { num, den, fps: num / den };
}

/** The ffprobe arguments that describe a file's streams and container as JSON. */
function ffprobeArgs(input) {
  return ['-v', 'error'].concat(/^https?:/.test(input) ? ['-rw_timeout', '60000000'] : [])
    .concat(['-print_format', 'json', '-show_streams', '-show_format', input]);
}

/** The ffprobe arguments that count a proxy's video frames and give its first frame's time. */
function countArgs(file) {
  return ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-print_format', 'json',
    '-show_entries', 'stream=nb_read_packets,start_time,r_frame_rate,avg_frame_rate,width,height', file];
}

/**
 * What the proxy is made from: the first video stream, its frame rate, its length in seconds, and
 * the audio to use (stereo from the first track with two or more channels, else the first two mono
 * tracks merged, else the one mono track, else none). Throws when there is no video.
 */
function describeSource(json) {
  const streams = json.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!video) throw new Error('no video stream in the file');
  const r = rate(video.avg_frame_rate !== '0/0' && video.avg_frame_rate ? video.avg_frame_rate : video.r_frame_rate) ||
    rate(video.r_frame_rate);
  if (!r) throw new Error('the frame rate of the video cannot be read');
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const index = (s) => audio.indexOf(s);
  const multi = audio.find((s) => Number(s.channels) >= 2);
  let audioPlan;
  if (multi) audioPlan = { kind: 'stereo', tracks: [index(multi)] };
  else if (audio.length >= 2) audioPlan = { kind: 'merge', tracks: [0, 1] };
  else if (audio.length === 1) audioPlan = { kind: 'mono', tracks: [0] };
  else audioPlan = { kind: 'none', tracks: [] };
  const seconds = Number(video.duration) > 0 ? Number(video.duration) : Number((json.format || {}).duration) || 0;
  const codec = [video.codec_name, video.profile].filter(Boolean).join(' ');
  return {
    rate: r,
    seconds,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    codec,
    audio: audioPlan,
  };
}

/**
 * The ffmpeg arguments that make the proxy of `input` (a URL or a path) as `output`.
 * source: from describeSource. fontFile: the font for the burnt-in text ('' for fontconfig's
 * default); burnIn false leaves the text out (for an ffmpeg without drawtext, in tests).
 */
function proxyArgs(input, output, source, { fontFile = '', burnIn = true } = {}) {
  const gop = Math.max(1, Math.round(source.rate.fps));
  // drawtext rounds the timecode rate to whole frames (29.97 counts as 30, without drop frame); the
  // player counts the same way.
  const font = fontFile ? `fontfile=${fontFile}:` : '';
  const box = 'fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=8:fontsize=h*0.045';
  const height = source.height > MAX_HEIGHT || !source.height ? MAX_HEIGHT : source.height;
  const video = [
    'yadif=mode=send_frame:deint=interlaced',
    `scale=-2:${height}`,
    'format=yuv420p',
  ].concat(burnIn ? [
    `drawtext=${font}timecode='00\\:00\\:00\\:00':timecode_rate=${source.rate.num}/${source.rate.den}:${box}:x=24:y=h-th-24`,
    `drawtext=${font}text='%{n}':${box}:x=w-tw-24:y=h-th-24`,
  ] : []).join(',');
  const graph = [`[0:v:0]${video}[v]`];
  const a = source.audio;
  if (a.kind === 'merge') graph.push(`[0:a:${a.tracks[0]}][0:a:${a.tracks[1]}]amerge=inputs=2[a]`);
  const args = ['-hide_banner', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1'];
  // Reconnecting is for reading over http (from Drive); a local file (a trimmed clip) has no such options.
  if (/^https?:/.test(input)) args.push('-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30', '-rw_timeout', '60000000');
  args.push('-i', input, '-filter_complex', graph.join(';'), '-map', '[v]');
  if (a.kind === 'merge') args.push('-map', '[a]');
  else if (a.kind !== 'none') args.push('-map', `0:a:${a.tracks[0]}`);
  args.push('-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '2500k', '-bufsize', '5000k',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0');
  if (a.kind !== 'none') args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  else args.push('-an');
  args.push('-sn', '-dn', '-movflags', '+faststart', output);
  return args;
}

/**
 * Reads ffmpeg's -progress output (key=value lines) and calls onTime(seconds) as the encoding
 * moves on. Returns a function taking chunks of output.
 */
function progressReader(onTime) {
  let rest = '';
  return (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim());
      if (m) onTime(Number(m[1]) / 1e6); // out_time_ms is in microseconds too
    }
  };
}

/** Runs a command; resolves with its output, or rejects with the end of its error output. */
function runCommand(cmd, args, { onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      const text = d.toString();
      if (onStdout) onStdout(text); else out += text;
    });
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} failed (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

/**
 * Makes the proxy of input as output. onProgress(fraction 0–1) is called as it goes. Returns what
 * the player needs: { fps: "num/den", frames, start (seconds of the first frame), width, height,
 * seconds, source: { codec, width, height, fps } }.
 */
async function makeProxy({ input, output, fontFile = '', burnIn = true, onProgress = () => {}, run = runCommand }) {
  const source = describeSource(JSON.parse(await run('ffprobe', ffprobeArgs(input))));
  console.log(`Source: ${source.codec} ${source.width}x${source.height} ${source.rate.num}/${source.rate.den} fps, ` +
    `${source.seconds.toFixed(2)} s, audio ${source.audio.kind}`);
  const read = progressReader((t) => { if (source.seconds > 0) onProgress(Math.min(1, t / source.seconds)); });
  await run('ffmpeg', proxyArgs(input, output, source, { fontFile, burnIn }), { onStdout: read });
  const made = JSON.parse(await run('ffprobe', countArgs(output))).streams[0] || {};
  const frames = Number(made.nb_read_packets) || 0;
  if (!frames) throw new Error('the proxy has no frames');
  return {
    fps: `${source.rate.num}/${source.rate.den}`,
    frames,
    start: Number(made.start_time) || 0,
    width: Number(made.width) || 0,
    height: Number(made.height) || 0,
    seconds: frames / source.rate.fps,
    source: { codec: source.codec, width: source.width, height: source.height, fps: Number(source.rate.fps.toFixed(3)) },
  };
}

module.exports = { rate, describeSource, ffprobeArgs, countArgs, proxyArgs, progressReader, runCommand, makeProxy };
