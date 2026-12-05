// Transkodera och Spara… in Inkorg → Visa och ändra valt klipp: converts a clip so that the profile of its
// intention (Video Profiles; the clip's Intention in Video Inbox, inbox.js) approves it: another codec, container, size, scan, audio layout or frame rate
// (docs/video-convert-plan.md; a frame rate by repeating or dropping whole frames). For each
// profile, a concrete target is picked from the clip's probe results (stored on the file) and the profile's rules (conversionPlan_); the
// window lists them, and the video-proxy job converts the clip as it trims one (with the in and
// out points, if set), into a new clip next to the original ("…-TRANSCODE.mp4", "…-TRIM-TRANSCODE.mov").
//
// Nothing writes MXF: an MXF can also just be rewrapped as a .mov ("Byt till .mov"). H.264 and
// H.265 are written as .mp4, ProRes as .mov.

// What the job can write, in the order a codec is picked when the clip's own is not allowed.
// mbit: ProRes's rate at 1920×1080 and 29.97 frames a second (Apple's figures; it grows with the
// size and the frame rate). depth: the bit depth the probe reports for it.
const CONVERT_CODECS = [
  { label: 'ProRes 422 HQ', codec: 'prores', prores: 3, pixFmt: 'yuv422p10le', depth: 10, mbit: 220 },
  { label: 'ProRes 422', codec: 'prores', prores: 2, pixFmt: 'yuv422p10le', depth: 10, mbit: 147 },
  { label: 'ProRes 422 LT', codec: 'prores', prores: 1, pixFmt: 'yuv422p10le', depth: 10, mbit: 102 },
  { label: 'ProRes 4444', codec: 'prores', prores: 4, pixFmt: 'yuv444p10le', alphaFmt: 'yuva444p10le', depth: 12, mbit: 330, alpha: true },
  { label: 'H.264 High', codec: 'h264', profile: 'high', pixFmt: 'yuv420p', depth: 8 },
  { label: 'H.264 Main', codec: 'h264', profile: 'main', pixFmt: 'yuv420p', depth: 8 },
  { label: 'H.265 Main', codec: 'hevc', profile: 'main', pixFmt: 'yuv420p', depth: 8 },
  { label: 'H.265 Main 10', codec: 'hevc', profile: 'main10', pixFmt: 'yuv420p10le', depth: 10 },
];
// The audio layouts (as the probe writes them) a conversion can make, in the order one is picked,
// and their tracks' channel counts.
const CONVERT_AUDIO = [
  { text: 'stereo (2 ch)', tracks: [2] },
  { text: '2 × mono (2 ch)', tracks: [1, 1] },
  { text: '4 × mono (4 ch)', tracks: [1, 1, 1, 1] },
  { text: '8 × mono (8 ch)', tracks: [1, 1, 1, 1, 1, 1, 1, 1] },
  { text: 'mono (1 ch)', tracks: [1] },
  { text: 'none', tracks: [] },
];
// Bits per pixel per frame, weighed by how efficient the clip's codec is: below REFUSE the clip is
// too compressed to be worth converting up, below WARN it is offered with a warning.
const QUALITY = { refuse: 0.05, warn: 0.10 };
// How many frames of 1920×1080 a second the job encodes (8 CPUs; rough), and reads from Drive.
const ENCODE_FPS = { prores: 120, h264: 45, hevc: 25 };
const READ_BYTES_PER_SECOND = 60e6;
// The longest a conversion may take: the job stops after 3 hours.
const CONVERT_MAX_MINUTES = 150;
const RATE_1080 = 1920 * 1080;
// The frame rates a clip can be converted to (as the probe writes them), when a profile wants another.
const FRAME_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];

const ALREADY_APPROVED = 'Klippet godkänns redan.';
// What the player says when a clip has no intention that is a profile (player.js, and here).
const NO_INTENTION = 'Du kan inte ändra ett klipp som inte har en Intention';

/** A frame rate as written for people: 23,976, 50. */
function fpsText_(fps) {
  return String(fps).replace('.', ',');
}

/** A frame rate as ffmpeg takes it: 29.97 → "30000/1001", 50 → "50". */
function fpsRatio_(fps) {
  const ntsc = { 23.976: '24000/1001', 29.97: '30000/1001', 59.94: '60000/1001', 119.88: '120000/1001' }[fps];
  return ntsc || String(fps);
}

/** "ProRes …" family of a probe codec name, for the quality guard and the container. */
function codecFamily_(codec) {
  const c = String(codec || '');
  if (/^H\.265/i.test(c)) return 'hevc';
  if (/^H\.264/i.test(c)) return 'h264';
  if (/^ProRes/i.test(c)) return 'prores';
  return 'other';
}

/** How much a bit of the codec counts compared with H.264. */
function codecEfficiency_(codec) {
  const c = String(codec || '');
  if (/^H\.265/i.test(c)) return 2;
  if (/^H\.264/i.test(c)) return 1;
  if (/^(ProRes|DNx)/i.test(c) || /dnxh/i.test(c)) return 0.25;
  if (/mpeg-?2/i.test(c)) return 0.5;
  return 0.5;
}

/**
 * The clip as the profiles see it, from its stored probe results: { probed, fps, width, height,
 * codec, mbit, scan, depth, alpha, audio, seconds, ext } (numbers where they are numbers).
 */
function clipForConversion_(file) {
  const p = file.properties || {};
  const num = function (key) { const n = Number(p[key]); return p[key] !== undefined && p[key] !== '' && isFinite(n) ? n : null; };
  return {
    probed: Boolean(p[PROBE_PROPERTY_KEYS.Codec]),
    fps: num(PROBE_PROPERTY_KEYS['Frame rate']),
    width: num(PROBE_PROPERTY_KEYS.Width),
    height: num(PROBE_PROPERTY_KEYS.Height),
    codec: String(p[PROBE_PROPERTY_KEYS.Codec] || ''),
    mbit: num(PROBE_PROPERTY_KEYS.Mbit),
    scan: String(p[PROBE_PROPERTY_KEYS.Scan] || '').replace(/\s*\(measured\)$/i, ''),
    depth: num(PROBE_PROPERTY_KEYS['Bit depth']),
    alpha: String(p[PROBE_PROPERTY_KEYS.Alpha] || 'No'),
    audio: String(p[PROBE_PROPERTY_KEYS.Audio] || ''),
    seconds: num(PROBE_PROPERTY_KEYS.Duration),
    ext: (/\.[^.]+$/.exec(String(file.name || '').toLowerCase()) || [''])[0],
  };
}

/** The profiles (readProfiles_) with the Video Inbox headers they are read against. */
function profilesForConversion_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(PROFILES_SHEET);
  if (!sheet) return null;
  const inbox = ss.getSheetByName('Video Inbox');
  const headers = inbox && inbox.getLastColumn()
    ? inbox.getRange(1, 1, 1, inbox.getLastColumn()).getDisplayValues()[0].map(function (h) { return String(h).trim(); })
    : VIDEO_INBOX_HEADERS.concat(PROBE_HEADERS);
  const profiles = readProfiles_(sheet, headers);
  profiles.names = profiles.columns.map(function (c) { return headers[c.col].toLowerCase(); });
  return profiles;
}

/**
 * What it takes for profile p (of profiles) to approve the clip: { name, ok, target, label,
 * changes, warnings, gb, minutes, min, max } when it can be converted (gb and minutes for the whole
 * clip; min and max: the profile's duration limits in seconds, for the window to judge a trim), or
 * { name, ok: false, reason } (in Swedish).
 */
function conversionPlan_(clip, profiles, p, sizeBytes) {
  const allows = function (name, value) {
    return profiles.names.every(function (n, i) {
      return n !== name || meetsRule_(value, p.rules[i], profiles.columns[i].bound);
    });
  };
  const rule = function (name, bound) {
    const i = profiles.names.findIndex(function (n, j) { return n === name && (profiles.columns[j].bound || null) === (bound || null); });
    return i >= 0 ? p.rules[i] : null;
  };
  const no = function (reason) { return { name: p.name, ok: false, reason: reason }; };
  const ruleShown = function (name) {
    const r = rule(name);
    return r ? ruleText_(r, name) : '';
  };
  const changes = [];
  const warnings = [];

  // Frame rate: kept, or changed by repeating (or dropping) whole frames: no interpolation, so no
  // artefacts and the same length; motion can hitch slightly on pans (one frame held a little longer
  // now and then). Up to the highest allowed rate at or above the clip's (23.976 → 50, not 25:
  // smaller hitches), else down to the highest below it.
  let rate = null;
  if (!allows('frame rate', clip.fps)) {
    const allowed = FRAME_RATES.filter(function (r) { return allows('frame rate', r); });
    if (!clip.fps || !allowed.length) {
      return no(`Bildfrekvensen ${fpsText_(clip.fps)} kan inte bli ${ruleShown('frame rate')}.`);
    }
    const up = allowed.filter(function (r) { return r >= clip.fps - 0.01; });
    rate = Math.max.apply(null, up.length ? up : allowed);
    changes.push(`${fpsText_(clip.fps)} → ${fpsText_(rate)} fps`);
    warnings.push(rate > clip.fps
      ? 'Bildfrekvensen ändras genom att bilder upprepas: samma längd och inga artefakter, men rörelser kan rycka lite i panoreringar.'
      : 'Bildfrekvensen sänks genom att bilder hoppas över: rörelser kan rycka lite.');
  }

  // Size: kept, or an allowed size with the same aspect ratio.
  let width = clip.width;
  let height = clip.height;
  if (!(allows('width', width) && allows('height', height))) {
    const ws = (rule('width') || []).filter(function (v) { return typeof v === 'number'; });
    const hs = (rule('height') || []).filter(function (v) { return typeof v === 'number'; });
    const aspect = clip.width / clip.height;
    const candidates = [];
    (ws.length ? ws : [null]).forEach(function (w) {
      (hs.length ? hs : [null]).forEach(function (h) {
        const W = w || Math.round((h * aspect) / 2) * 2;
        const H = h || Math.round((w / aspect) / 2) * 2;
        if (W && H && Math.abs(W / H - aspect) < 0.01 && allows('width', W) && allows('height', H)) candidates.push([W, H]);
      });
    });
    if (!candidates.length) {
      return no(`Storleken ${clip.width}×${clip.height} kan inte bli ${ruleShown('width') || '…'}×${ruleShown('height') || '…'} (ett annat bildformat).`);
    }
    width = candidates[0][0];
    height = candidates[0][1];
    changes.push(`${clip.width}×${clip.height} → ${width}×${height}`);
    if (width * height > clip.width * clip.height) warnings.push(`Klippet skalas upp från ${clip.width}×${clip.height}: det blir inte skarpare.`);
  }

  // Scan: deinterlaced, or flagged as interlaced; one field order to the other is not offered.
  let scan = null;
  if (!allows('scan', clip.scan)) {
    const interlaced = /^Interlaced/i.test(clip.scan);
    if (interlaced && allows('scan', 'Progressive')) scan = 'progressive';
    else if (!interlaced && allows('scan', 'Interlaced TFF')) scan = 'tff';
    else if (!interlaced && allows('scan', 'Interlaced BFF')) scan = 'bff';
    else return no(`${clip.scan || 'Okänd'} scan kan inte bli ${ruleShown('scan')}.`);

    changes.push(`${clip.scan} → ${{ progressive: 'Progressive', tff: 'Interlaced TFF', bff: 'Interlaced BFF' }[scan]}`);
    if (scan === 'progressive') warnings.push('Klippet avflätas: varannan rörelsefas går förlorad.');
  }
  if (rate !== null && (/^Interlaced/i.test(clip.scan) || scan === 'tff' || scan === 'bff')) {
    return no('Bildfrekvensen kan inte ändras på sammanflätade klipp än.');
  }

  // Alpha: kept if allowed, else dropped; a clip without alpha cannot get one.
  let alpha = clip.alpha;
  if (!allows('alpha', alpha)) {
    if (alpha === 'Yes' && allows('alpha', 'No')) {
      alpha = 'No';
      warnings.push('Alfakanalen tas bort.');
    } else {
      return no('Profilen kräver en alfakanal, och klippet har ingen.');
    }
  }

  // Audio: kept if allowed, else the first allowed layout.
  let audio = null;
  if (!allows('audio', clip.audio)) {
    const pick = CONVERT_AUDIO.filter(function (a) { return allows('audio', a.text); })[0];
    if (!pick) return no(`Ljudet ${clip.audio} kan inte bli ${ruleShown('audio')}.`);
    audio = pick.tracks;
    changes.push(`ljud ${clip.audio} → ${pick.text}`);
    if (clip.audio === 'none' && pick.tracks.length) warnings.push('Klippet har inget ljud: tyst ljud läggs till.');
    if (clip.audio !== 'none' && !pick.tracks.length) warnings.push('Ljudet tas bort.');
  }

  // The video: as it is when nothing about it has to change, else the first codec that fits.
  const fps = rate || clip.fps; // the new clip's
  let video = 'copy';
  let label = clip.codec;
  let videoMbit = clip.mbit || 0;
  const pictureKept = width === clip.width && height === clip.height && !scan && !rate && alpha === clip.alpha;
  if (!(pictureKept && allows('codec', clip.codec) && allows('bit depth', clip.depth) && allows('mbit', clip.mbit))) {
    const family = codecFamily_(clip.codec);
    // The clip's own codec first, then its family's, then the rest.
    const rank = function (c) { return c.label === clip.codec ? 0 : c.codec === family ? 1 : 2; };
    const ordered = CONVERT_CODECS.slice().sort(function (a, b) { return rank(a) - rank(b); });
    if (alpha === 'Yes') ordered.sort(function (a, b) { return (b.alpha ? 1 : 0) - (a.alpha ? 1 : 0); });
    const scale = (width * height) / RATE_1080;
    let chosen = null;
    ordered.some(function (c) {
      if (!allows('codec', c.label) || !allows('bit depth', c.depth)) return false;
      if (alpha === 'Yes' && !c.alpha) return false;
      let mbit;
      let kbit = 0;
      let maxKbit = 0;
      if (c.codec === 'prores') {
        mbit = Math.round(c.mbit * scale * (fps / 29.97) * 10) / 10;
      } else {
        const efficiency = c.codec === 'hevc' ? 2 : 1;
        // The clip's own rate, kept within what is sensible for the codec and what the profile allows.
        const sensible = (0.3 / efficiency) * width * height * fps / 1e6;
        mbit = Math.min(clip.mbit || sensible / 2, sensible);
        const max = (rule('mbit', 'max') || [])[0];
        const min = (rule('mbit', 'min') || [])[0];
        if (typeof max === 'number') mbit = Math.min(mbit, max * 0.9);
        if (typeof min === 'number') mbit = Math.max(mbit, min * 1.1);
        mbit = Math.round(mbit * 10) / 10;
        kbit = Math.round(mbit * 1000);
        maxKbit = Math.round(typeof max === 'number' ? Math.max(kbit, max * 1000) : kbit * 1.5);
      }
      if (!allows('mbit', mbit)) return false;
      chosen = { c: c, mbit: mbit, kbit: kbit, maxKbit: maxKbit };
      return true;
    });
    if (!chosen) return no(`Ingen kodek som profilen godkänner (${ruleShown('codec') || 'alla'}) passar med ${ruleShown('mbit') || 'bithastigheten'}.`);
    const c = chosen.c;
    video = { codec: c.codec, pixFmt: alpha === 'Yes' && c.alphaFmt ? c.alphaFmt : c.pixFmt };
    if (c.prores !== undefined) video.prores = c.prores;
    if (c.profile) video.profile = c.profile;
    if (chosen.kbit) { video.kbit = chosen.kbit; video.maxKbit = chosen.maxKbit; }
    label = c.label;
    videoMbit = chosen.mbit;
    if (c.label !== clip.codec) changes.unshift(`${clip.codec} → ${c.label}`);
    else changes.unshift(`${c.label} kodas om`);
    // Too little to work with: bits per pixel per frame, weighed by the codec.
    if (clip.mbit && clip.width && clip.height && clip.fps) {
      const bpp = (clip.mbit * 1e6) / (clip.width * clip.height * clip.fps) * codecEfficiency_(clip.codec);
      if (bpp < QUALITY.refuse) {
        return no(`Klippet är för hårt komprimerat (${String(clip.mbit).replace('.', ',')} Mbit/s) för att bli ${c.label}.`);
      }
      if (bpp < QUALITY.warn) warnings.push(`Klippet är hårt komprimerat (${String(clip.mbit).replace('.', ',')} Mbit/s): kvaliteten blir inte bättre.`);
    }
  }

  // The container: H.264 and H.265 are written as .mp4; everything else as .mov. Copied video
  // keeps an .mp4, and anything else (MXF too) goes in a .mov.
  const family = video === 'copy' ? codecFamily_(clip.codec) : video.codec;
  const container = video === 'copy'
    ? ((family === 'h264' || family === 'hevc') && (clip.ext === '.mp4' || clip.ext === '.m4v') ? 'mp4' : 'mov')
    : (family === 'h264' || family === 'hevc' ? 'mp4' : 'mov');
  const ext = container === 'mp4' && clip.ext === '.m4v' ? '.m4v' : '.' + container;
  if (ext !== clip.ext) changes.push(`${clip.ext || '(ingen)'} → ${ext}`);

  if (video === 'copy' && !audio && ext === clip.ext) {
    return no(allows('duration', clip.seconds) ? ALREADY_APPROVED : 'Bara längden stämmer inte: sätt in- och ut-punkter och Spara.');
  }

  // How big and how long, for the whole clip.
  const outChannels = audio ? audio.reduce(function (a, b) { return a + b; }, 0)
    : (Number((/\((\d+) ch\)/.exec(clip.audio) || [])[1]) || 0);
  const audioMbit = container === 'mp4' ? (audio ? audio.length : 1) * 0.192 : outChannels * 1.152;
  const seconds = clip.seconds || 0;
  const gb = ((videoMbit + audioMbit) * 1e6 / 8) * seconds / 1e9;
  const frames = seconds * fps;
  const encodeFps = video === 'copy' ? Infinity : ENCODE_FPS[video.codec] * RATE_1080 / Math.max(width * height, clip.width * clip.height);
  const minutes = Math.max(frames / encodeFps, (Number(sizeBytes) || 0) / READ_BYTES_PER_SECOND) / 60 + 1;

  return {
    name: p.name, ok: true, label: label + ', ' + ext, changes: changes, warnings: warnings,
    target: { video: video, width: width !== clip.width || height !== clip.height ? width : null,
              height: width !== clip.width || height !== clip.height ? height : null, scan: scan, audio: audio,
              fps: rate === null ? null : fpsRatio_(rate),
              container: container, label: label + ', ' + ext },
    gb: Math.round(gb * 10) / 10, minutes: Math.round(minutes),
    min: typeof (rule('duration', 'min') || [])[0] === 'number' ? rule('duration', 'min')[0] : null,
    max: typeof (rule('duration', 'max') || [])[0] === 'number' ? rule('duration', 'max')[0] : null,
  };
}

/** The ".mov" option for an MXF: the same streams in a .mov, nothing re-encoded. */
function movPlan_(clip, sizeBytes) {
  return {
    name: 'Byt till .mov', key: '.mov', ok: true, label: clip.codec + ', .mov', changes: ['.mxf → .mov, inget kodas om'], warnings: [],
    target: { video: 'copy', width: null, height: null, scan: null, audio: null, container: 'mov', label: 'samma innehåll, .mov' },
    gb: Math.round((Number(sizeBytes) || 0) / 1e8) / 10, minutes: Math.round((Number(sizeBytes) || 0) / READ_BYTES_PER_SECOND / 60 + 1),
    min: null, max: null,
  };
}

/**
 * The conversions for file: { probed, options: [plan, …] }, each plan with a key (the profile's
 * name, or '.mov'). Profiles that already approve the clip, or cannot, say why.
 */
function conversionOptions_(file) {
  const clip = clipForConversion_(file);
  const options = [];
  if (clip.ext === '.mxf') options.push(movPlan_(clip, file.size));
  if (!clip.probed) return { probed: false, options: options };
  const profiles = profilesForConversion_();
  (profiles ? profiles.list : []).forEach(function (p) {
    const plan = conversionPlan_(clip, profiles, p, file.size);
    plan.key = p.name;
    options.push(plan);
  });
  return { probed: true, options: options };
}

/**
 * The one conversion Transkodera och Spara… makes of file: to the profile of its intention
 * (sesport.intention). { probed, intention, plan } with plan as conversionPlan_ gives it (key: the
 * profile's name), or { probed, intention, plan: null, reason } when there is nothing to do or it
 * cannot be done. An MXF not probed yet can still become a .mov as it is ("Byt till .mov"); a probed
 * one is never kept as MXF, so there is always something to do.
 */
function conversionFor_(file) {
  const clip = clipForConversion_(file);
  const intention = String((file.properties || {})[INTENTION_PROPERTY] || '').trim();
  const mov = clip.ext === '.mxf' ? movPlan_(clip, file.size) : null;
  if (!clip.probed) {
    return { probed: false, intention: intention, plan: mov,
             reason: mov ? '' : 'Klippet är inte analyserat än, så det kan inte jämföras med Intentionens krav.' };
  }
  const profiles = profilesForConversion_();
  const profile = profiles && profileFor_(profiles, intention);
  if (!profile) return { probed: true, intention: intention, plan: null, reason: NO_INTENTION };
  const plan = conversionPlan_(clip, profiles, profile, file.size);
  plan.key = profile.name;
  return plan.ok ? { probed: true, intention: profile.name, plan: plan }
    : { probed: true, intention: profile.name, plan: null, reason: plan.reason };
}

/** Called by the window when a clip is shown: what Transkodera och Spara… would do (conversionFor_). */
function conversionPlan(fileId) {
  const file = Drive.Files.get(fileId, { supportsAllDrives: true, fields: 'id,name,mimeType,size,properties' });
  return conversionFor_(file);
}

/**
 * Called by the window: converts fileId as conversionFor_ says, with the frames inFrame..outFrame.
 * key: the plan the person was shown (the intention's name, or '.mov'); md5: the content they looked
 * at. Returns { run } for trimStatus. The target is worked out again here: the window only names it.
 */
function saveConversion(fileId, key, inFrame, outFrame, md5) {
  const cfg = proxyConfig_();
  const file = trimmableFile_(cfg, fileId, md5);
  const found = conversionFor_(file);
  if (!found.plan) throw new Error(found.reason);
  if (found.plan.key !== key) throw new Error(`Klippets Intention är nu ${found.intention || 'tom'}. Stäng och öppna klippet igen.`);
  const option = found.plan;
  const proxy = readProxyStatus_(cfg, proxyObject_(file));
  const frames = proxy && proxy.state === 'done' ? Number(proxy.frames) : 0;
  if (!frames) throw new Error('Klippet har ingen förhandsvisning än. Stäng och öppna det igen.');
  const first = Math.round(Number(inFrame));
  const last = Math.round(Number(outFrame));
  if (!(first >= 0) || !(last >= first) || last >= frames) throw new Error(`In- och ut-punkten stämmer inte (${inFrame}–${outFrame}).`);
  const part = (last - first + 1) / frames;
  if (option.gb * part * 1e9 > TRIM_MAX_BYTES) {
    throw new Error(`Det transkodade klippet blir ungefär ${Math.round(option.gb * part)} GB, och här går det upp till ` +
      `${Math.round(TRIM_MAX_BYTES / 1e9)} GB. Sätt in- och ut-punkter, eller välj en profil med lägre bithastighet.`);
  }
  if (option.minutes * part > CONVERT_MAX_MINUTES) {
    throw new Error(`Transkodningen skulle ta ungefär ${Math.round(option.minutes * part)} minuter, och jobbet får ta högst ` +
      `${CONVERT_MAX_MINUTES} minuter. Sätt in- och ut-punkter för en kortare del.`);
  }
  return startTrimJob_(cfg, file, { MODE: 'trim', IN_FRAME: String(first), OUT_FRAME: String(last),
    TRIMMED: first > 0 || last < frames - 1 ? '1' : '0', TARGET: JSON.stringify(option.target) });
}
