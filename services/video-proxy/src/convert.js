// Converts a video to a target picked by the Asset Manager from a profile in Video Profiles
// (apps/video-assets/src/convert.js): another codec, container, size, scan or audio layout, at the
// same frame rate or another (docs/video-convert-plan.md). In and out points are applied in the same pass, as
// in a trim (trim.js), so the result has exactly the frames inFrame..outFrame.
//
// A target (the job's TARGET, as JSON):
//   video      'copy' (the video as it is), or { codec: 'prores' | 'h264' | 'hevc', prores (0–4,
//              ProRes's flavour), profile ('high', 'main', 'main10'), pixFmt, kbit, maxKbit }
//   width, height   a new size (same aspect ratio), or null to keep it
//   scan       'progressive' (deinterlaced at the same frame rate), 'tff' or 'bff' (progressive
//              frames flagged as interlaced), or null to keep it
//   audio      null to keep the tracks, or the new tracks' channel counts: [2] is stereo,
//              [1, 1, 1, 1, 1, 1, 1, 1] is 8 × mono, [] is none. The stereo pair is the clip's first
//              two channels (a mono clip on both sides); channels past it are silent.
//   fps        a new frame rate ("50", "30000/1001"), or null to keep it: whole frames are repeated
//              (or dropped), never interpolated, so the clip keeps its length. Progressive only.
//   container  'mov' or 'mp4'
//   label      what it becomes, for the log and the file ("ProRes 422 HQ, .mov")
'use strict';
const { INTRA, addFrames, encodeArgs } = require('./trim');

const CONTAINERS = { mov: { ext: '.mov', contentType: 'video/quicktime' }, mp4: { ext: '.mp4', contentType: 'video/mp4' } };
// Transfer functions of HDR video (PQ and HLG): converting those needs tone mapping (a later phase).
const HDR = ['smpte2084', 'arib-std-b67'];

/** "30000/1001" or "50" as a number. */
function rateOf(text) {
  const [n, d] = String(text).split('/').map(Number);
  return n / (d || 1);
}

/** The frames a conversion writes for count kept frames at fps: as many as last as long at the new rate. */
function framesWritten(count, fps, target) {
  return target && target.fps ? Math.max(1, Math.round((count * rateOf(target.fps)) / fps)) : count;
}

/**
 * A start timecode (HH:MM:SS:FF, or ; for drop frame) moved to another frame rate: the same
 * HH:MM:SS, the frames scaled (12 of 24 → 25 of 50). '' for ''.
 */
function retime(timecode, fromFps, toFps) {
  const m = /^(\d\d):(\d\d):(\d\d)[:;.](\d\d)$/.exec(timecode || '');
  if (!m) return '';
  const from = Math.round(fromFps);
  const to = Math.round(toFps);
  const ff = Math.min(to - 1, Math.floor((Number(m[4]) * to) / from));
  return `${m[1]}:${m[2]}:${m[3]}:${String(ff).padStart(2, '0')}`;
}

/** Why a clip cannot be converted yet (in Swedish, for the window), or '' when it can. */
function unsupported(source, target) {
  if (target.video === 'copy') return '';
  if (HDR.includes(source.colorTransfer)) return 'HDR-klipp kan inte transkoderas än (färgerna skulle bli fel).';
  if (Math.abs(source.rotation) === 90) return 'Stående klipp kan inte transkoderas än.';
  const interlaced = ['tt', 'tb', 'bb', 'bt'].includes(source.fieldOrder);
  if (target.fps && (interlaced || target.scan === 'tff' || target.scan === 'bff')) {
    return 'Bildfrekvensen kan inte ändras på sammanflätade klipp än.';
  }
  return '';
}

/** The video filters for target: deinterlace or flag fields, scale, pixel format. */
function videoFilters(source, target) {
  const interlaced = ['tt', 'tb', 'bb', 'bt'].includes(source.fieldOrder);
  const filters = [];
  const scan = target.scan || (interlaced ? null : 'progressive');
  if (target.scan === 'progressive' && interlaced) filters.push('bwdif=mode=send_frame:parity=auto:deint=all');
  if (target.width && target.height) {
    // Interlaced kept interlaced: each field scaled on its own.
    filters.push(`scale=${target.width}:${target.height}:flags=lanczos${interlaced && !target.scan ? ':interl=1' : ''}`, 'setsar=1');
  }
  // A new frame rate: whole frames repeated or dropped (a phone's variable rate becomes constant).
  if (target.fps) filters.push(`fps=${target.fps}`);
  if (scan === 'tff' || scan === 'bff') filters.push(`setfield=${scan}`);
  filters.push(`format=${target.video.pixFmt}`);
  return filters;
}

/** The encoder's arguments for target.video (scan: the field order written, if interlaced). */
function encoderArgs(target, interlace, fps) {
  const v = target.video;
  if (v.codec === 'prores') {
    const args = ['-c:v', 'prores_ks', '-profile:v', String(v.prores), '-vendor', 'apl0'];
    if (interlace) args.push('-flags', '+ildct');
    return args;
  }
  const encoder = { h264: 'libx264', hevc: 'libx265' }[v.codec];
  if (!encoder) throw new Error(`converting to ${v.codec} is not supported`);
  const kbit = Math.max(500, Math.round(v.kbit));
  const max = Math.max(kbit, Math.round(v.maxKbit || kbit * 1.5));
  const args = ['-c:v', encoder, '-preset', encoder === 'libx265' ? 'fast' : 'medium', '-b:v', `${kbit}k`, '-maxrate', `${max}k`,
    '-bufsize', `${max * 2}k`, '-g', String(Math.max(1, Math.round(fps * 2)))];
  if (v.profile) args.push('-profile:v', v.profile);
  if (encoder === 'libx264' && interlace) args.push('-flags', '+ildct+ilme', '-x264-params', `${interlace}=1`);
  if (encoder === 'libx265') args.push('-tag:v', 'hvc1');
  return args;
}

/**
 * The audio part: maps, filters and codecs. Keeping the tracks copies them where the container
 * takes them (PCM is rewritten in .mov, as a trim does; PCM in .mp4 becomes AAC). New tracks are
 * made from the clip's first two channels, or from silence when it has no audio.
 */
function audioArgs(source, target, silenceInput) {
  const codec = target.container === 'mp4' ? ['aac', '-b:a', '192k'] : ['pcm_s24le'];
  if (!target.audio) {
    const args = ['-map', '0:a?'];
    source.audio.forEach((c, i) => {
      if (target.container === 'mp4' && /^pcm_/.test(c)) args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, '192k');
      else args.push(`-c:a:${i}`, /^pcm_/.test(c) ? c : 'copy');
    });
    return { args, filter: '' };
  }
  const tracks = target.audio;
  if (!tracks.length) return { args: ['-an'], filter: '' };
  const parts = [];
  // Every input channel in one stream, then the stereo pair: channels 1 and 2 (or 1 on both sides).
  const inputs = source.audio.length ? source.audio.map((c, i) => `[0:a:${i}]`) : [`[${silenceInput}:a]`];
  const channels = source.audio.length ? source.audioChannels.reduce((a, b) => a + b, 0) : 2;
  parts.push(inputs.length > 1 ? `${inputs.join('')}amerge=inputs=${inputs.length}[all]` : `${inputs[0]}anull[all]`);
  parts.push(`[all]aresample=48000,pan=stereo|c0=c0|c1=${channels > 1 ? 'c1' : 'c0'}[pair]`);
  const total = tracks.reduce((a, b) => a + b, 0);
  parts.push(`[pair]asplit=${tracks.length}${tracks.map((t, i) => `[p${i}]`).join('')}`);
  const args = [];
  let at = 0; // the first channel of the track, counted over all tracks
  tracks.forEach((n, i) => {
    let pan;
    if (total === 1) pan = 'mono|c0=0.5*c0+0.5*c1'; // one mono track: both sides
    else {
      const chans = [];
      for (let c = 0; c < n; c++) chans.push(`c${c}=${at + c < 2 ? 'c' + (at + c) : '0*c0'}`);
      pan = `${n === 1 ? 'mono' : n === 2 ? 'stereo' : n + 'c'}|${chans.join('|')}`;
    }
    parts.push(`[p${i}]pan=${pan}[a${i}]`);
    args.push('-map', `[a${i}]`, `-c:a:${i}`, ...codec.slice(0, 1));
    if (codec.length > 1) args.push(`-b:a:${i}`, codec[2]);
    at += n;
  });
  return { args, filter: parts.join(';') };
}

/**
 * The ffmpeg arguments that write frames inFrame..outFrame (both kept) of input to output,
 * converted to target. http inputs get ffmpeg's reconnect options.
 */
function convertArgs(input, output, source, { inFrame, outFrame, target }) {
  const count = outFrame - inFrame + 1;
  if (!(inFrame >= 0) || !(count >= 1)) throw new Error(`no frames between ${inFrame} and ${outFrame}`);
  if (!CONTAINERS[target.container]) throw new Error(`converting to ${target.container} is not supported`);
  const fps = source.rate.fps;
  const outFps = target.fps ? rateOf(target.fps) : fps;
  const outCount = framesWritten(count, fps, target);
  const args = ['-hide_banner', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1'];
  if (/^https?:/.test(input)) args.push('-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30', '-rw_timeout', '60000000');
  args.push('-ss', (inFrame / fps).toFixed(6), '-i', input);
  const needsSilence = target.audio && target.audio.length && !source.audio.length;
  if (needsSilence) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  const audio = audioArgs(source, target, 1);
  const filters = [];
  let videoMap = '0:v:0';
  let interlace = '';
  if (target.video === 'copy') {
    // The frames as they are; a cut that does not start on a keyframe is re-encoded like the original.
    if (inFrame === 0 || INTRA.includes(source.codec)) args.push('-c:v', 'copy');
    else args.push(...encodeArgs(source));
  } else {
    const interlaced = ['tt', 'tb', 'bb', 'bt'].includes(source.fieldOrder);
    interlace = target.scan === 'tff' || target.scan === 'bff' ? target.scan
      : !target.scan && interlaced ? (source.fieldOrder === 'bb' || source.fieldOrder === 'bt' ? 'bff' : 'tff') : '';
    filters.push(`[0:v:0]${videoFilters(source, target).join(',')}[v]`);
    videoMap = '[v]';
  }
  if (audio.filter) filters.push(audio.filter);
  if (filters.length) args.push('-filter_complex', filters.join(';'));
  args.push('-map', videoMap, ...audio.args, '-map_metadata', '0', '-frames:v', String(outCount), '-t', (count / fps).toFixed(6));
  if (target.video !== 'copy') {
    args.push(...encoderArgs(target, interlace, outFps));
    if (interlace) args.push('-field_order', interlace === 'tff' ? 'tt' : 'bb');
  }
  let timecode = addFrames(source.timecode, inFrame, Math.round(fps));
  if (target.fps && Math.round(outFps) !== Math.round(fps)) timecode = retime(timecode, fps, outFps);
  if (timecode) args.push('-timecode', timecode);
  args.push('-movflags', '+faststart', '-f', target.container, output);
  return args;
}

module.exports = { CONTAINERS, rateOf, retime, framesWritten, unsupported, videoFilters, encoderArgs, audioArgs, convertArgs };
