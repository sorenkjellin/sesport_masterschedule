// Drive "Images" folder -> the "Image Assets" sheet.
// Lists every image in the folder (IMAGES_FOLDER_ID) and its subfolders, sorted by path, with its
// size in pixels and aspect ratio. The list is rebuilt on every run (Bilder → Lista bilder i Google
// Drive); an image gone from Drive loses its row. Only columns A–H are written.
//
// The master schedule lists the same folder in its "Elmo images" tab, for uploading to Elmo
// (apps/master-schedule/src/elmoImages.js). This list is the start of moving image handling here.

const IMAGE_SHEET_NAME = 'Image Assets';
const IMAGE_HEADERS = ['Drive file ID', 'Name', 'Drive modified', 'Size', 'Width', 'Height', 'Aspect', 'Path'];
// An exact ratio is shown as width:height in lowest terms while both are at most this (16:9, 2:3);
// otherwise as width / height, rounded to two decimals (1998 × 1080 is 1.85).
const MAX_ASPECT_TERM = 32;

/** Menu: Bilder → Lista bilder i Google Drive. */
function listDriveImages() {
  const found = driveImageFiles_(requiredProperty_('IMAGES_FOLDER_ID'));
  found.sort(function (a, b) { return a.relPath.localeCompare(b.relPath); });
  const sheet = getOrCreateSheet_(IMAGE_SHEET_NAME, IMAGE_HEADERS);
  const width = IMAGE_HEADERS.length;
  const last = sheet.getLastRow();
  if (last > 1) sheet.getRange(2, 1, last - 1, width).clearContent();
  if (found.length) {
    const range = sheet.getRange(2, 1, found.length, width);
    // Text, so names and timestamps stay as written; the sizes are numbers (D–F), for sorting.
    range.setNumberFormat('@');
    sheet.getRange(2, 4, found.length, 3).setNumberFormat('0');
    range.setValues(found.map(function (f) {
      return [f.id, f.name, f.modified, f.size, f.width || '', f.height || '', imageAspect_(f.width, f.height), folderPath_(f.relPath)];
    }));
    // Each image's modified time links to its preview in Drive, as in Video Assets.
    writeLinkedCells_(sheet, 2, 3, found.map(function (f) { return { text: f.modified, url: driveFileUrl_(f.id) }; }));
  }
  toast_('Listade ' + found.length + ' bilder från Drive', 'Bilder');
}

/**
 * Every image in the folder and its subfolders: { id, name, relPath, modified (ISO), size, width,
 * height }. Width and height are as the image is shown (a photo turned a quarter is swapped), 0 when
 * Drive does not know them (e.g. SVG). One Drive request per folder (per 1000 items).
 */
function driveImageFiles_(folderId, prefix, out) { // also mimeType, rotation (Drive's quarter turns)
  prefix = prefix || '';
  out = out || [];
  const folders = [];
  let pageToken;
  do {
    const res = Drive.Files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, size, imageMediaMetadata(width, height, rotation))',
      pageSize: 1000, pageToken: pageToken,
      corpora: 'allDrives', supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    (res.files || []).forEach(function (f) {
      const name = f.name.replace(/\//g, '-');
      if (f.mimeType === 'application/vnd.google-apps.folder') {
        folders.push({ id: f.id, prefix: prefix + name + '/' });
      } else if (/^image\//.test(f.mimeType || '')) {
        const meta = f.imageMediaMetadata || {};
        const turned = Math.abs(Number(meta.rotation) || 0) % 2 === 1;
        const w = Number(meta.width) || 0;
        const h = Number(meta.height) || 0;
        out.push({ id: f.id, name: f.name, relPath: prefix + name, modified: new Date(f.modifiedTime).toISOString(),
                   size: Number(f.size || 0), width: turned ? h : w, height: turned ? w : h,
                   mimeType: f.mimeType, rotation: Number(meta.rotation) || 0 });
      }
    });
    pageToken = res.nextPageToken;
  } while (pageToken);
  folders.forEach(function (sub) { driveImageFiles_(sub.id, sub.prefix, out); });
  return out;
}

/**
 * The exact aspect ratio: "16:9" (lowest terms, both at most MAX_ASPECT_TERM), else a decimal
 * rounded to at most two places ("1.85", "2.4"); '' when unknown. No rounding to a near ratio:
 * 1920 × 1081 is 1.78, not 16:9.
 */
function imageAspect_(width, height) {
  if (!width || !height) return '';
  let a = width, b = height;
  while (b) { const t = a % b; a = b; b = t; }
  const w = width / a, h = height / a;
  if (w <= MAX_ASPECT_TERM && h <= MAX_ASPECT_TERM) return w + ':' + h;
  return String(Math.round((width / height) * 100) / 100);
}

// --- Bilder → Normalisera bilder ------------------------------------------------------------------
// Scales every image in the Images folder to the graphics' sizes, in place: the video-proxy job
// (services/video-proxy/src/images.js) does the work, as the job's service account, and writes its
// progress to images/normalise.json in PROXY_BUCKET. The watcher mails whoever started it when it is
// done, and rebuilds Image Assets.

const IMAGE_SIZES = { landscape: { width: 1920, height: 1080 }, portrait: { width: 720, height: 1080 } };
const NORMALISE_FORMATS = ['image/png', 'image/jpeg'];
const NORMALISE_OBJECT = 'images/normalise';
const IMAGE_JOBS_KEY = 'IMAGE_NORMALISE_JOBS';
const IMAGE_JOB_WAIT_MS = 4 * 60 * 60 * 1000;

/**
 * What Normalisera bilder does with an image (from driveImageFiles_): { width, height } to scale it
 * to, or { skip } (format, unknown size, rotated, square, done). The job applies the same rule
 * (normaliseTarget in services/video-proxy/src/images.js).
 */
function normaliseTarget_(f) {
  if (NORMALISE_FORMATS.indexOf(f.mimeType) < 0) return { skip: 'format' };
  if (!f.width || !f.height) return { skip: 'unknown size' };
  if (f.rotation) return { skip: 'rotated' };
  if (f.width === f.height) return { skip: 'square' };
  const size = IMAGE_SIZES[f.width > f.height ? 'landscape' : 'portrait'];
  if (f.width === size.width && f.height === size.height) return { skip: 'done' };
  return size;
}

/** Menu: Bilder → Normalisera bilder. Shows what will change, asks, and starts the job. */
function normaliseImages() {
  const ui = SpreadsheetApp.getUi();
  const folderId = requiredProperty_('IMAGES_FOLDER_ID');
  const plan = normalisePlan_(driveImageFiles_(folderId));
  if (!plan.total) {
    ui.alert('Normalisera bilder', 'Alla bilder har redan rätt storlek (eller hoppas över).' + plan.skipped, ui.ButtonSet.OK);
    return;
  }
  const answer = ui.alert(`Normalisera ${plan.total} bilder?`,
    `${plan.landscape} liggande blir 1920 × 1080 och ${plan.portrait} stående blir 720 × 1080. ` +
    'En bild som inte redan är 16:9 (eller 2:3) blir utdragen.\n\n' +
    'Bilderna skrivs över i Drive och deras tidigare versioner raderas: originalen går inte att få tillbaka.' +
    plan.skipped + '\n\nDet tar några minuter, och du får ett mail när det är klart.', ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  startNormaliseJob_(folderId);
  toast_(`Normaliserar ${plan.total} bilder. Du får ett mail när det är klart.`, 'Bilder', 10);
}

/** How many images would change, by orientation, and a sentence about those left alone. */
function normalisePlan_(images) {
  const counts = {};
  const plan = { total: 0, landscape: 0, portrait: 0 };
  images.forEach(function (f) {
    const t = normaliseTarget_(f);
    if (t.skip) { counts[t.skip] = (counts[t.skip] || 0) + 1; return; }
    plan.total++;
    plan[t.width > t.height ? 'landscape' : 'portrait']++;
  });
  const words = { square: 'kvadratiska', rotated: 'roterade foton', format: 'i andra format än PNG och JPEG',
                  'unknown size': 'utan känd storlek' };
  const parts = Object.keys(words).filter(function (k) { return counts[k]; }).map(function (k) { return counts[k] + ' ' + words[k]; });
  plan.skipped = parts.length ? '\n\nLämnas som de är: ' + parts.join(', ') + '.' : '';
  return plan;
}

/** Starts the job, unless a normalising run is going on already; remembers who to mail. */
function startNormaliseJob_(folderId) {
  const cfg = proxyConfig_();
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const status = readProxyStatus_(cfg, NORMALISE_OBJECT);
    const busy = cache.get('images-normalise-start') ||
      (status && status.state === 'working' && Date.now() - Date.parse(status.updated) < PROXY_STALE_MS);
    if (busy) throw new Error('Bilderna normaliseras redan. Vänta tills det är klart.');
    const run = Utilities.getUuid();
    startJob_(cfg, { MODE: 'images', FOLDER_ID: folderId, OBJECT: NORMALISE_OBJECT, RUN_ID: run });
    cache.put('images-normalise-start', run, 300); // until the job has written its first status
    const by = Session.getActiveUser().getEmail();
    if (by) {
      const jobs = imageJobs_();
      jobs.push({ run: run, by: by, started: Date.now() });
      PropertiesService.getScriptProperties().setProperty(IMAGE_JOBS_KEY, JSON.stringify(jobs));
    }
    console.log(`Started ${cfg.job.name} (images) for ${folderId}, run ${run}`);
  } finally {
    lock.releaseLock();
  }
}

function imageJobs_() {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty(IMAGE_JOBS_KEY) || '[]');
  } catch (e) {
    return [];
  }
}

/**
 * For the watcher, every minute: once a normalising run is done (or failed, or stopped), rebuilds
 * Image Assets and mails whoever started it. Returns how many mails were sent.
 */
function mailFinishedImageJobs_() {
  const jobs = imageJobs_();
  if (!jobs.length) return 0;
  const cfg = proxyConfig_();
  const status = readProxyStatus_(cfg, NORMALISE_OBJECT);
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const left = [];
  let sent = 0;
  let listed = false;
  jobs.forEach(function (job) {
    const ours = status && status.run === job.run;
    const stale = ours && status.state === 'working' && Date.now() - Date.parse(status.updated) >= PROXY_STALE_MS;
    if (!ours || (status.state === 'working' && !stale)) {
      if (Date.now() - job.started < IMAGE_JOB_WAIT_MS) left.push(job);
      else console.log(`Gave up waiting for normalising run ${job.run}`);
      return;
    }
    if (!listed) {
      try { listDriveImages(); } catch (e) { console.log('Image Assets not rebuilt: ' + e.message); }
      listed = true;
    }
    const sheet = ss.getSheetByName(IMAGE_SHEET_NAME);
    const url = ss.getUrl() + (sheet ? '#gid=' + sheet.getSheetId() : '');
    const changed = status.changed || [];
    const failed = status.failed || [];
    let subject, body;
    if (status.state === 'done') {
      subject = failed.length ? `Bilderna är normaliserade, ${failed.length} misslyckades` : 'Bilderna är normaliserade';
      body = `${changed.length} av ${status.total} bilder har nu 1920 × 1080 eller 720 × 1080.\n`;
    } else {
      subject = 'Normaliseringen av bilderna avbröts';
      body = `Jobbet avbröts${status.message ? ': ' + status.message : ''}. ${changed.length} av ${status.total} bilder hann bli klara; ` +
        'kör Normalisera bilder igen för resten.\n';
    }
    if (failed.length) body += '\nMisslyckades:\n' + failed.map(function (f) { return `  ${f.name}: ${f.message}`; }).join('\n') + '\n';
    if (changed.length) body += '\nÄndrade:\n' + changed.map(function (n) { return '  ' + n; }).join('\n') + '\n';
    body += `\nImage Assets: ${url}\nI master-schedulet: kör Lista bilder och Ladda upp nya bilder till Elmo, så får Elmo de nya.\n`;
    try {
      sendMail_(job.by, subject, body + '\n— seSPORT Asset Manager', { name: 'seSPORT Asset Manager' });
      sent++;
    } catch (e) {
      console.log(`No mail about normalising to ${job.by}: ${e.message}`);
    }
  });
  PropertiesService.getScriptProperties().setProperty(IMAGE_JOBS_KEY, JSON.stringify(left));
  return sent;
}
