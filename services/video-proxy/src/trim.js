// Trims a video to the frames from inFrame to outFrame (both kept), as picked in the Asset
// Manager's player on its proxy, which has the same frames (proxy.js).
//
// - Formats where every frame stands alone (ProRes, DNxHD/HR, …) are cut without re-encoding:
//   exact to the frame, the frames unchanged, quick.
// - H.264 and H.265 are re-encoded, since a cut without it could only start at a keyframe: the
//   same profile, pixel format, bitrate and field order as the original.
// - PCM audio is written again in the same format (exact to the sample, lossless); other audio is
//   copied (exact to an audio packet, some 20 ms).
// - The container stays the same (by the file's extension), except that MXF becomes MOV (nothing
//   writes MXF: Drive cannot play it). A start timecode moves with the in point: 10:00:00:00
//   trimmed from frame 20 at 25 fps starts at 10:00:00:20.
'use strict';
const { rate } = require('./proxy');

// Codecs whose every frame is a keyframe.
const INTRA = ['prores', 'dnxhd', 'dnxhr', 'mjpeg', 'jpeg2000', 'v210', 'v410', 'rawvideo', 'cfhd', 'qtrle', 'png'];
const ENCODERS = { h264: 'libx264', hevc: 'libx265' };
// The container written for each extension read: MXF is read, and written as MOV.
const FORMATS = { '.mov': 'mov', '.mp4': 'mp4', '.m4v': 'mp4', '.mxf': 'mov' };

/** What trimming needs to know about the original, from ffprobe's JSON. */
function describeForTrim(json) {
  const streams = json.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!video) throw new Error('no video stream in the file');
  const r = rate(video.avg_frame_rate && video.avg_frame_rate !== '0/0' ? video.avg_frame_rate : video.r_frame_rate);
  if (!r) throw new Error('the frame rate of the video cannot be read');
  const tags = Object.assign({}, (json.format || {}).tags, video.tags);
  const bitrate = Number(video.bit_rate) || Number((json.format || {}).bit_rate) || 0;
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const matrix = (video.side_data_list || []).find((d) => d.rotation !== undefined);
  return {
    codec: video.codec_name,
    profile: video.profile || '',
    pixFmt: video.pix_fmt || '',
    fieldOrder: video.field_order || '',
    bitrate,
    rate: r,
    timecode: tags.timecode || '',
    audio: audio.map((s) => s.codec_name),
    audioChannels: audio.map((s) => Number(s.channels) || 1),
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    colorTransfer: video.color_transfer || '',
    rotation: matrix ? Number(matrix.rotation) || 0 : 0,
  };
}

/**
 * The container to write for a file name, and the written file's extension (.mxf becomes .mov);
 * throws for one this does not trim.
 */
function formatOf(name) {
  const ext = (/\.[^.]+$/.exec(String(name).toLowerCase()) || [''])[0];
  const format = FORMATS[ext];
  if (!format) throw new Error(`trimming ${ext || 'files without an extension'} is not supported (only .mov, .mp4 and .mxf)`);
  return { format, ext: ext === '.mxf' ? '.mov' : ext };
}

/**
 * A timecode hh:mm:ss:ff moved on by frames, counting base frames a second (the frame rate
 * rounded). '' for none, or for drop-frame timecode (hh:mm:ss;ff), which is left as it is.
 */
function addFrames(timecode, frames, base) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2}):(\d{2})$/.exec(String(timecode || ''));
  if (!m) return '';
  const total = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * base + Number(m[4]) + frames;
  const day = 24 * 3600 * base;
  const t = ((total % day) + day) % day;
  const pad = (n) => String(n).padStart(2, '0');
  const s = Math.floor(t / base);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(t % base)}`;
}

/** The video encoder's arguments for a codec that has to be re-encoded. */
function encodeArgs(source) {
  const encoder = ENCODERS[source.codec];
  if (!encoder) throw new Error(`trimming ${source.codec} is not supported yet`);
  const kbit = Math.max(1000, Math.round((source.bitrate || 10e6) / 1000));
  const args = ['-c:v', encoder, '-preset', 'medium', '-b:v', `${kbit}k`, '-maxrate', `${Math.round(kbit * 1.5)}k`,
    '-bufsize', `${kbit * 2}k`];
  if (source.pixFmt) args.push('-pix_fmt', source.pixFmt);
  const interlaced = source.fieldOrder === 'tt' || source.fieldOrder === 'tb' ? 'tff'
    : source.fieldOrder === 'bb' || source.fieldOrder === 'bt' ? 'bff' : '';
  if (encoder === 'libx264') {
    const profile = { 'constrained baseline': 'baseline', baseline: 'baseline', main: 'main', high: 'high',
      'high 10': 'high10', 'high 4:2:2': 'high422', 'high 4:4:4 predictive': 'high444' }[source.profile.toLowerCase()];
    if (profile) args.push('-profile:v', profile);
    if (interlaced) args.push('-flags', '+ildct+ilme', '-x264-params', `${interlaced}=1`);
  } else {
    args.push('-tag:v', 'hvc1');
    if (/main 10/i.test(source.profile)) args.push('-profile:v', 'main10');
  }
  return args;
}

/**
 * The ffmpeg arguments that write frames inFrame to outFrame (both kept) of input to output in
 * format. http inputs get ffmpeg's reconnect options.
 */
function trimArgs(input, output, source, { inFrame, outFrame, format }) {
  const count = outFrame - inFrame + 1;
  if (!(inFrame >= 0) || !(count >= 1)) throw new Error(`no frames between ${inFrame} and ${outFrame}`);
  const fps = source.rate.fps;
  const args = ['-hide_banner', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1'];
  if (/^https?:/.test(input)) args.push('-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30', '-rw_timeout', '60000000');
  // Seeking before the input: exact for formats of only keyframes (and decoded exactly when
  // re-encoding). -frames:v keeps exactly count frames; -t ends the audio with them.
  args.push('-ss', (inFrame / fps).toFixed(6), '-i', input, '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0',
    '-frames:v', String(count), '-t', (count / fps).toFixed(6));
  if (INTRA.includes(source.codec)) args.push('-c:v', 'copy');
  else args.push(...encodeArgs(source));
  source.audio.forEach((codec, i) => {
    args.push(`-c:a:${i}`, /^pcm_/.test(codec) ? codec : 'copy');
  });
  const timecode = addFrames(source.timecode, inFrame, Math.round(fps));
  if (timecode) args.push('-timecode', timecode);
  args.push('-movflags', '+faststart', '-f', format, output);
  return args;
}

module.exports = { INTRA, describeForTrim, formatOf, addFrames, encodeArgs, trimArgs };
