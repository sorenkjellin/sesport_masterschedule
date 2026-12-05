// Inkorg → Visa och ändra valt klipp: plays the video on the selected row of Video Inbox in a
// dialog (playerDialog.html), frame by frame, with its timecode. Only in the inbox: clips are
// trimmed before they go to production (in production, Drive's own player is enough).
//
// Every new video in Video Inbox gets its proxy when it is first probed (startInboxProxies_), so it
// is ready when opened. When a video leaves the inbox (actions.js), its proxies are deleted
// (leaveInbox_).
//
// In and out points can be set, and the dialog shows the new length and which profiles it meets
// (lengthRules_). Spara, and Transkodera och Spara… (convert.js), save a NEW clip next to the original,
// which is left as it is: "Elitloppet.mov" gives "Elitloppet-TRIM.mov", "Elitloppet-TRANSCODE.mp4"
// or "Elitloppet-TRIM-TRANSCODE.mp4". The new clip is an upload like any other: the watcher lists
// it in Video Inbox, mails about it and probes it. Deleting clips no longer needed is left to the
// people using the inbox.
//
// Chrome cannot play ProRes or MXF, so the dialog plays a proxy: a small H.264 copy with exactly
// the same frames, made by the Cloud Run job video-proxy (services/video-proxy) and kept in a
// Cloud Storage bucket for 30 days. The first time a video is opened the job makes its proxy, and
// the dialog waits, showing how far it has come.
//
// The proxy is named by the Drive file ID and its content's MD5, so a new version of a video gets a
// new proxy. Next to it, <name>.json holds its status (written by the job). This script reads that
// status, and the dialog plays the proxy, through links signed with an HMAC key of an account that
// may only read the bucket, so the people using the dialog need no access to the bucket.
//
// Script Properties: PROXY_BUCKET (the bucket), PROXY_KEY_ID and PROXY_KEY_SECRET (the HMAC key),
// PROXY_JOB (optional, default video-proxy). The job is in the DMC job's project and region
// (DMC_GCP_PROJECT, DMC_REGION). See docs/video-proxy.md.

// The tab a clip can be picked from; column A is its Drive file ID and B its name.
const PLAYER_SHEETS = ['Video Inbox'];
const PICK_A_CLIP = 'Välj ett klipp i fliken Video Inbox.';
// Video Inbox's column saying whether a clip's proxy is ready, so it can be viewed and edited (column Q, after the probe's). The
// Asset Manager writes READY_WAITING when it starts the job; the job writes "Working on it...",
// READY_YES or "Error: …" (services/video-proxy/src/main.js).
const READY_HEADER = 'Ready for edit';
const READY_WAITING = 'Waiting to start job...';
const READY_YES = 'Yes';
// How long a status may go without news before the job is taken to have died (it writes every 10 s).
const PROXY_STALE_MS = 3 * 60 * 1000;
// The Script Property listing the new clips being made, so whoever started one is mailed when it is
// done (mailFinishedNewClips_), and how long one is waited for.
const NEW_CLIP_JOBS_KEY = 'NEW_CLIP_JOBS';
const NEW_CLIP_WAIT_MS = 4 * 3600 * 1000;
// After starting the job, how long to wait for its first status before starting it again.
const PROXY_START_SECONDS = 5 * 60;
// The largest trimmed clip the job can hold: it is written in the job's memory (32 GB) before it
// is uploaded.
const TRIM_MAX_BYTES = 24e9;
// The containers a trim can read (services/video-proxy/src/trim.js); an MXF is written as a .mov.
const TRIM_EXTENSIONS = /\.(mov|mp4|m4v|mxf)$/i;
// How long a signed link works.
const PROXY_LINK_SECONDS = 3600;

/** The Cloud Run job that makes proxies (the `job` argument of the Cloud Run API in lib.js). */
function proxyJob_() {
  return {
    project: requiredProperty_('DMC_GCP_PROJECT'),
    region: optionalProperty_('DMC_REGION', 'europe-north1'),
    name: optionalProperty_('PROXY_JOB', 'video-proxy'),
  };
}

/** The proxy job's settings, the bucket and the key; throws naming what is not set. */
function proxyConfig_() {
  return {
    job: proxyJob_(),
    bucket: requiredProperty_('PROXY_BUCKET'),
    keyId: requiredProperty_('PROXY_KEY_ID'),
    secret: requiredProperty_('PROXY_KEY_SECRET'),
  };
}

/** Menu: Inkorg → Visa och ändra valt klipp. */
function showSelectedVideo() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const pick = selectedVideo_(sheet, sheet.getActiveRange());
  if (pick.error) {
    ui.alert('Visa video', pick.error, ui.ButtonSet.OK);
    return;
  }
  // What the dialog converts to and judges the length by is the intention stored on the file: make
  // sure it is the one the row shows (handleEdit stores it, but may have failed).
  try {
    const stored = (Drive.Files.get(pick.id, { supportsAllDrives: true, fields: 'properties' }).properties || {})[INTENTION_PROPERTY];
    if (stored !== pick.intention) {
      const props = {};
      props[INTENTION_PROPERTY] = pick.intention;
      setDriveProperties_(pick.id, props);
    }
  } catch (e) {
    console.log(`The intention of ${pick.id} was not checked on the file: ${e.message}`);
  }
  const template = HtmlService.createTemplateFromFile('playerDialog');
  template.data = JSON.stringify({ id: pick.id, name: pick.name }).replace(/</g, '\\u003c');
  ui.showModalDialog(template.evaluate().setWidth(1100).setHeight(760), pick.name);
}

/**
 * The clip on range's first row of sheet: { id, name, intention }, or { error } (in Swedish) when
 * sheet is not a video tab, the row is not a clip, the file is not a video or is gone, or the clip
 * has no Intention that is a profile (it is trimmed and converted for that profile).
 */
function selectedVideo_(sheet, range) {
  if (PLAYER_SHEETS.indexOf(sheet.getName()) < 0 || !range) return { error: PICK_A_CLIP };
  const row = range.getRow();
  if (row < 2 || row > sheet.getLastRow()) return { error: PICK_A_CLIP };
  const cells = sheet.getRange(row, 1, 1, 2).getDisplayValues()[0];
  const id = String(cells[0]).trim();
  const name = String(cells[1]).trim() || id;
  if (!id) return { error: PICK_A_CLIP };
  let mimeType;
  try {
    mimeType = DriveApp.getFileById(id).getMimeType();
  } catch (e) {
    return { error: `"${name}" finns inte längre i Drive. Uppdatera listan.` };
  }
  if (!isVideoFile_(mimeType)) return { error: `"${name}" är ingen video.` };
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0].map(function (h) { return String(h).trim(); });
  const at = headers.indexOf(INTENTION_HEADER);
  const intention = at >= 0 ? String(sheet.getRange(row, at + 1).getDisplayValue()).trim() : '';
  const profileSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PROFILES_SHEET);
  const profile = intention && profileSheet ? profileFor_(readProfiles_(profileSheet, headers), intention) : null;
  if (!profile) return { error: NO_INTENTION };
  return { id: id, name: name, intention: profile.name };
}

/**
 * Called by the dialog, again and again while it waits. Returns the proxy's state:
 *   { state: 'done', url, info, rules, file }  play url (signed for an hour); info as the job wrote
 *                                       it; rules: what the profiles say about its length
 *                                       (lengthRules_); file: { md5, name, size, trimmable }
 *   { state: 'working', percent }      being made
 *   { state: 'starting' }              the job was started and has not reported yet
 *   { state: 'error', message }        it failed; call again with retry true to try again
 *   { state: 'trimming' }              a new clip is being made from it: see trimStatus
 */
function videoProxy(fileId, retry) {
  const cfg = proxyConfig_();
  const file = Drive.Files.get(fileId, { supportsAllDrives: true, fields: 'id,name,mimeType,md5Checksum,size,modifiedTime,properties' });
  if (!isVideoFile_(file.mimeType)) throw new Error(`"${file.name}" är ingen video.`);
  const now = Date.now();
  const trim = readProxyStatus_(cfg, trimObject_(fileId));
  if (trim && trim.state === 'working' && now - Date.parse(trim.updated) < PROXY_STALE_MS) return { state: 'trimming' };
  const object = proxyObject_(file);
  const status = readProxyStatus_(cfg, object);
  if (status && status.state === 'done') {
    return { state: 'done', url: signedStorageUrl_(cfg, 'GET', object + '.mp4', PROXY_LINK_SECONDS, new Date(now)), info: status,
             rules: lengthRulesOrError_(file.properties || {}),
             file: { md5: file.md5Checksum || '', name: file.name || '', size: Number(file.size) || 0,
                     trimmable: TRIM_EXTENSIONS.test(file.name || '') && Boolean(file.md5Checksum) } };
  }
  if (status && status.state === 'working' && now - Date.parse(status.updated) < PROXY_STALE_MS) {
    return { state: 'working', percent: Number(status.percent) || 0 };
  }
  if (status && status.state === 'error' && !retry) return { state: 'error', message: String(status.message || '') };
  return startProxy_(cfg, file, object, Boolean(retry));
}

// --- The profiles and the length (trimming) ---------------------------------------------------------

/** lengthRules_, or { error } when the profiles cannot be read: the player works without them. */
function lengthRulesOrError_(properties) {
  try {
    return lengthRules_(properties);
  } catch (e) {
    console.log('Profiles not read for the player: ' + e.message);
    return { error: e.message };
  }
}

/**
 * What Video Profiles says about the clip's length, so the dialog can judge a new length while it
 * is trimmed: { probed, profiles: [{ name, min, max }] }, listing the profiles that allow everything
 * about the clip but its length, with their Min and Max duration in whole seconds (null for none).
 * The clip is as its probe results stored on the file describe it (properties); probed is false
 * when it has none. The rules are those of validation.js: a trimmed clip is still the same codec,
 * size and so on. A clip with an intention (sesport.intention) that is a profile is judged by that
 * profile only; one without (from before intentions) by all of them.
 */
function lengthRules_(properties) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const profileSheet = ss.getSheetByName(PROFILES_SHEET);
  if (!properties[PROBE_PROPERTY_KEYS.Duration]) return { probed: false, profiles: [] };
  if (!profileSheet) return { probed: true, profiles: [] };
  const inbox = ss.getSheetByName('Video Inbox');
  const headers = inbox && inbox.getLastColumn()
    ? inbox.getRange(1, 1, 1, inbox.getLastColumn()).getDisplayValues()[0].map(function (h) { return String(h).trim(); })
    : VIDEO_INBOX_HEADERS.concat(PROBE_HEADERS);
  const profiles = readProfiles_(profileSheet, headers);
  // The clip as a Video Inbox row ({ value, text } per column), from its stored results.
  const row = headers.map(function (h) {
    const key = PROBE_PROPERTY_KEYS[h];
    const text = key && properties[key] !== undefined ? String(properties[key]) : '';
    return { value: cellValue_('', text), text: text };
  });
  const isLength = function (c) { return headers[c.col].toLowerCase() === 'duration'; };
  const own = profileFor_(profiles, properties[INTENTION_PROPERTY]);
  const list = [];
  (own ? [own] : profiles.list).forEach(function (p) {
    let min = null;
    let max = null;
    const allowed = profiles.columns.every(function (c, i) {
      if (!isLength(c)) return meetsRule_(row[c.col].value, p.rules[i], c.bound);
      const limit = p.rules[i] && typeof p.rules[i][0] === 'number' ? p.rules[i][0] : null;
      if (c.bound === 'min') min = limit;
      else if (c.bound === 'max') max = limit;
      else if (p.rules[i]) return meetsRule_(row[c.col].value, p.rules[i], null); // an exact length: kept as is
      return true;
    });
    if (allowed) list.push({ name: p.name, min: min, max: max });
  });
  return { probed: true, profiles: list };
}

/**
 * Starts the job for file unless it was started in the last PROXY_START_SECONDS (by anyone): two
 * people opening a new video at once start it once. retry: start it even so.
 */
function startProxy_(cfg, file, object, retry) {
  const cache = CacheService.getScriptCache();
  const key = 'proxy-start:' + object;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (cache.get(key) && !retry) return { state: 'starting' };
    startJob_(cfg, { FILE_ID: file.id, OBJECT: object });
    cache.put(key, '1', PROXY_START_SECONDS);
  } finally {
    lock.releaseLock();
  }
  setReady_(file.id, READY_WAITING);
  console.log(`Started ${cfg.job.name} for "${file.name}" (${file.id}) -> ${object}`);
  return { state: 'starting' };
}

/** Starts the job with env (plus who asked); a missing role is explained in Swedish. */
function startJob_(cfg, env) {
  try {
    runCloudRunJob_(cfg.job, {
      env: Object.assign({ REQUESTED_BY: Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() }, env),
    });
  } catch (e) {
    if (/\b403\b|PERMISSION_DENIED/.test(e.message)) {
      throw new Error(`Du får inte starta jobbet som gör förhandsvisningar och nya klipp. Be en administratör ge dig rollen ` +
        `"Cloud Run Jobs Executor With Overrides" på jobbet ${cfg.job.name}.`);
    }
    throw e;
  }
}

// --- Making a new clip (Spara, Transkodera och Spara…) ------------------------------------------------------
// Starts the job in trim mode: it cuts (and converts) the clip into a new clip next to it, and
// leaves the original as it is. The job writes its progress to trims/<file ID>.json, with the run's
// ID; trimStatus reads it.

/** Where a file's trim status goes in the bucket, without extension. */
function trimObject_(fileId) {
  return 'trims/' + fileId;
}

/**
 * Called by the dialog: makes a new clip of the frames inFrame..outFrame (both kept) of fileId. md5:
 * the content the person looked at; a file changed since is refused. Returns { run } to follow
 * with trimStatus.
 */
function saveTrim(fileId, inFrame, outFrame, md5) {
  const cfg = proxyConfig_();
  const file = trimmableFile_(cfg, fileId, md5);
  const first = Math.round(Number(inFrame));
  const last = Math.round(Number(outFrame));
  const proxy = readProxyStatus_(cfg, proxyObject_(file));
  const frames = proxy && proxy.state === 'done' ? Number(proxy.frames) : 0;
  if (!(first >= 0) || !(last >= first) || (frames && last >= frames)) {
    throw new Error(`In- och ut-punkten stämmer inte (${inFrame}–${outFrame}).`);
  }
  if (frames && first === 0 && last === frames - 1) throw new Error('Sätt en in- eller ut-punkt först.');
  const estimate = frames ? Number(file.size) * (last - first + 1) / frames : Number(file.size);
  if (estimate > TRIM_MAX_BYTES) {
    throw new Error(`Det nya klippet blir ungefär ${Math.round(estimate / 1e9)} GB, och här går det att spara klipp ` +
      `upp till ${Math.round(TRIM_MAX_BYTES / 1e9)} GB.`);
  }
  return startTrimJob_(cfg, file, { MODE: 'trim', IN_FRAME: String(first), OUT_FRAME: String(last) });
}

/** The file to make a new clip from; throws (in Swedish) when it changed, or a job is already making one. */
function trimmableFile_(cfg, fileId, md5) {
  const file = Drive.Files.get(fileId, { supportsAllDrives: true, fields: 'id,name,mimeType,md5Checksum,size,properties' });
  if (!TRIM_EXTENSIONS.test(file.name || '')) throw new Error(`"${file.name}" kan inte ändras här: bara .mov, .mp4 och .mxf.`);
  if (!md5 || file.md5Checksum !== md5) throw new Error('Klippet har ändrats sedan fönstret öppnades. Stäng och öppna det igen.');
  const running = readProxyStatus_(cfg, trimObject_(fileId));
  if (running && running.state === 'working' && Date.now() - Date.parse(running.updated) < PROXY_STALE_MS) {
    throw new Error('Ett nytt klipp görs redan av det här klippet.');
  }
  return file;
}

function startTrimJob_(cfg, file, env) {
  const run = Utilities.getUuid();
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (cache.get('trim-start:' + file.id)) throw new Error('Ett nytt klipp görs redan av det här klippet.');
    startJob_(cfg, Object.assign({ FILE_ID: file.id, OBJECT: trimObject_(file.id), EXPECTED_MD5: file.md5Checksum, RUN_ID: run }, env));
    cache.put('trim-start:' + file.id, run, 300); // until the job has written its first status
    const by = Session.getActiveUser().getEmail();
    if (by) {
      const jobs = newClipJobs_();
      jobs.push({ run: run, fileId: file.id, from: file.name, by: by, started: Date.now() });
      PropertiesService.getScriptProperties().setProperty(NEW_CLIP_JOBS_KEY, JSON.stringify(jobs));
    }
  } finally {
    lock.releaseLock();
  }
  console.log(`Started ${cfg.job.name} (${env.MODE}) for "${file.name}" (${file.id}), run ${run}`);
  return { run: run };
}

/** The new clips being made: [{ run, fileId, from (the original's name), by (who), started }]. */
function newClipJobs_() {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty(NEW_CLIP_JOBS_KEY) || '[]');
  } catch (e) {
    return [];
  }
}

/**
 * For the watcher, every minute: mails whoever started a new clip once the job is done (or failed),
 * with links to Video Inbox and the clip, and forgets it. One not done within NEW_CLIP_WAIT_MS is
 * forgotten. Returns how many mails were sent. Runs under the script lock (the watcher's).
 */
function mailFinishedNewClips_() {
  const jobs = newClipJobs_();
  if (!jobs.length) return 0;
  const cfg = proxyConfig_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const inbox = ss.getSheetByName('Video Inbox');
  const inboxUrl = ss.getUrl() + (inbox ? '#gid=' + inbox.getSheetId() : '');
  const left = [];
  let sent = 0;
  jobs.forEach(function (job) {
    let mail = null;
    try {
      const status = readProxyStatus_(cfg, trimObject_(job.fileId));
      const ours = status && status.run === job.run;
      const what = ours && status.action === 'convert' ? 'transkodat' : 'utklippt';
      if (ours && status.state === 'done') {
        mail = { subject: 'Nytt klipp klart: ' + status.name,
          body: `${status.name} är klart: ${what} från ${job.from}, som är orört.\n\n` +
            `Det kommer upp i Video Inbox inom en minut: ${inboxUrl}\nÖppna det i Drive: ${driveFileUrl_(status.id)}\n` };
      } else if (ours && status.state === 'error') {
        mail = { subject: 'Det nya klippet blev inte klart: ' + job.from,
          body: `Det nya klippet av ${job.from} kunde inte sparas: ${status.message}\n\nOriginalklippet är orört. Video Inbox: ${inboxUrl}\n` };
      } else if (ours && status.state === 'working' && Date.now() - Date.parse(status.updated) >= PROXY_STALE_MS) {
        mail = { subject: 'Det nya klippet blev inte klart: ' + job.from,
          body: `Jobbet som gjorde ett nytt klipp av ${job.from} avbröts. Originalklippet är orört; försök igen.\n\nVideo Inbox: ${inboxUrl}\n` };
      } else if (Date.now() - job.started < NEW_CLIP_WAIT_MS) {
        left.push(job);
        return;
      } else {
        console.log(`Gave up waiting for the new clip of ${job.from} (run ${job.run})`);
        return;
      }
      sendMail_(job.by, mail.subject, mail.body + '\n— seSPORT Asset Manager', { name: 'seSPORT Asset Manager' });
      sent++;
    } catch (e) {
      console.log(`No mail about the new clip of ${job.from} to ${job.by}: ${e.message}`);
      if (!mail && Date.now() - job.started < NEW_CLIP_WAIT_MS) left.push(job); // could not read the status: try again
    }
  });
  PropertiesService.getScriptProperties().setProperty(NEW_CLIP_JOBS_KEY, JSON.stringify(left));
  return sent;
}

/**
 * Called by the dialog while the job makes a new clip. run: the one it started ('' for any, when
 * the dialog was opened meanwhile). Returns { state: 'starting' }, { state: 'working', action,
 * step, percent }, { state: 'done', action, id, name, seconds } (the new clip) or
 * { state: 'error', action, message }.
 */
function trimStatus(fileId, run) {
  const cfg = proxyConfig_();
  const status = readProxyStatus_(cfg, trimObject_(fileId));
  if (!status || (run && status.run !== run)) {
    const started = CacheService.getScriptCache().get('trim-start:' + fileId);
    if (run && !started) return { state: 'error', message: 'Trimningen startade inte. Se jobbets loggar i Cloud Run.' };
    return { state: 'starting' };
  }
  if (status.state === 'working' && Date.now() - Date.parse(status.updated) >= PROXY_STALE_MS) {
    return { state: 'error', action: status.action, message: 'Jobbet avbröts, och inget nytt klipp sparades (om det inte hann spara).' };
  }
  return { state: status.state, action: status.action || 'trim', step: status.step || '', percent: Number(status.percent) || 0,
           id: status.id || '', name: status.name || '', seconds: status.seconds, message: status.message || '' };
}

/** The row (from 2) of sheet whose column A is fileId; 0 when none. */
function rowOfFile_(sheet, fileId) {
  const last = sheet.getLastRow();
  if (last < 2) return 0;
  const ids = sheet.getRange(2, 1, last - 1, 1).getDisplayValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === fileId) return i + 2;
  return 0;
}

// --- Proxies made in advance, and leaving the inbox ---------------------------------------------------

/**
 * For each video in Video Inbox (files: its rows, in order) whose Ready for edit (ready, same order)
 * is empty: "Yes" when its proxy is there, else starts the proxy job ("Waiting to start job..."),
 * so it is ready when someone opens it. Returns how many were started; nothing when the player is
 * not set up. A video that fails is logged and left empty, so the next rebuild tries again.
 */
function startInboxProxies_(sheet, files, ready) {
  if (!optionalProperty_('PROXY_BUCKET', '') || !optionalProperty_('PROXY_KEY_ID', '') || !optionalProperty_('PROXY_KEY_SECRET', '')) return 0;
  const col = readyColumn_(sheet);
  if (!col) return 0;
  const cfg = proxyConfig_();
  let started = 0;
  files.forEach(function (f, i) {
    if (String(ready[i] || '').trim() || !isVideoFile_(f.mimeType)) return;
    try {
      const file = Drive.Files.get(f.id, { supportsAllDrives: true, fields: 'id,name,mimeType,md5Checksum,size,modifiedTime' });
      const object = proxyObject_(file);
      const status = readProxyStatus_(cfg, object);
      if (status && status.state === 'done') {
        sheet.getRange(i + 2, col).setValue(READY_YES);
        return;
      }
      if (status && status.state === 'working' && Date.now() - Date.parse(status.updated) < PROXY_STALE_MS) return;
      startProxy_(cfg, file, object, false); // writes READY_WAITING
      started++;
    } catch (e) {
      console.log(`No proxy started for ${f.id}: ${e.message}`);
    }
  });
  return started;
}

/** Video Inbox's Ready for edit column (from 1), or 0 when the tab has none. */
function readyColumn_(sheet) {
  return readHeaderColumn_(sheet, READY_HEADER);
}

/** The column (from 1) of sheet headed header (ignoring case), or 0 when none. */
function readHeaderColumn_(sheet, header) {
  if (!sheet || sheet.getLastColumn() < 1) return 0;
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0]
    .map(function (h) { return String(h).trim().toLowerCase(); });
  return headers.indexOf(header.toLowerCase()) + 1;
}

/** Writes text in fileId's Ready for edit cell in Video Inbox, if it has a row there. */
function setReady_(fileId, text) {
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Video Inbox');
    const col = readyColumn_(sheet);
    const row = col ? rowOfFile_(sheet, fileId) : 0;
    if (row) sheet.getRange(row, col).setValue(text);
  } catch (e) {
    console.log(`${READY_HEADER} not written for ${fileId}: ${e.message}`);
  }
}

/**
 * A video leaves Video Inbox (actions.js): its proxies and trim status are deleted from the bucket.
 * A failure is logged, and never stops the move. Returns how many objects were deleted.
 */
function leaveInbox_(fileId) {
  try {
    return deleteProxies_(fileId);
  } catch (e) {
    console.log(`The proxies of ${fileId} were not deleted (the bucket deletes them within 30 days): ${e.message}`);
    return 0;
  }
}

/**
 * Deletes a file's proxies (all versions) and trim status from the bucket, as the user running
 * this: the Action column's edit trigger runs as its owner, who needs to be allowed to delete
 * objects in the bucket (the project's owner is). Returns how many objects were deleted.
 */
function deleteProxies_(fileId) {
  const bucket = optionalProperty_('PROXY_BUCKET', '');
  if (!bucket) return 0;
  const base = 'https://storage.googleapis.com/storage/v1/b/' + encodeURIComponent(bucket) + '/o';
  const names = [];
  ['proxies/' + fileId + '-', trimObject_(fileId) + '.'].forEach(function (prefix) {
    const res = googleApiRequest_(base + '?fields=items(name)&prefix=' + encodeURIComponent(prefix), { method: 'get' },
      'Listing the proxies of ' + fileId);
    (res.items || []).forEach(function (o) { names.push(o.name); });
  });
  names.forEach(function (name) {
    googleApiRequest_(base + '/' + encodeURIComponent(name), { method: 'delete' }, 'Deleting ' + name);
  });
  if (names.length) console.log(`Deleted ${names.length} proxy file(s) of ${fileId}`);
  return names.length;
}

/** Where a file's proxy goes in the bucket, without extension: by its ID and content. */
function proxyObject_(file) {
  const version = file.md5Checksum ? String(file.md5Checksum).slice(0, 12)
    : String(file.size || 0) + '-' + String(file.modifiedTime || '').replace(/\D/g, '');
  return 'proxies/' + file.id + '-' + version;
}

/** The status the job wrote for object (see services/video-proxy/src/main.js); null when none. */
function readProxyStatus_(cfg, object) {
  const res = UrlFetchApp.fetch(signedStorageUrl_(cfg, 'GET', object + '.json', 300, new Date()), { muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code === 404) return null;
  if (code !== 200) throw new Error(storageErrorText_(code, res.getContentText(), cfg.bucket));
  return JSON.parse(res.getContentText());
}

/** A Cloud Storage error as a sentence for the dialog. */
function storageErrorText_(code, body, bucket) {
  const reason = (/<Code>([^<]+)<\/Code>/.exec(body) || [])[1] || String(body).slice(0, 200);
  if (reason === 'SignatureDoesNotMatch' || reason === 'InvalidAccessKeyId') {
    return `Nyckeln till förhandsvisningarna (PROXY_KEY_ID, PROXY_KEY_SECRET) stämmer inte: ${reason}.`;
  }
  if (code === 403) return `Nyckeln får inte läsa bucketen ${bucket} (${reason}).`;
  return `Cloud Storage svarade ${code}: ${reason}`;
}

// --- Signed links (Cloud Storage V4 signing with an HMAC key) ---------------------------------------
// https://cloud.google.com/storage/docs/access-control/signing-urls-manually. The scheme is AWS
// Signature V4 with Google's names; the tests check it against AWS's published example.

const GCS_SIGNING = {
  host: 'storage.googleapis.com', algorithm: 'GOOG4-HMAC-SHA256', keyPrefix: 'GOOG4', request: 'goog4_request',
  region: 'auto', service: 'storage', paramPrefix: 'X-Goog-',
};

/** A link to bucket/object in Cloud Storage that works for seconds from now, for method. */
function signedStorageUrl_(cfg, method, object, seconds, now) {
  return signedUrlV4_(GCS_SIGNING, {
    method: method, host: GCS_SIGNING.host, path: '/' + cfg.bucket + '/' + object,
    keyId: cfg.keyId, secret: cfg.secret, seconds: seconds, now: now,
  });
}

/**
 * A V4 query-string signed URL. scheme: GCS_SIGNING (or AWS's names, in the tests). o: { method,
 * host, path (not yet encoded), keyId, secret, seconds, now }. Only the host header is signed.
 */
function signedUrlV4_(scheme, o) {
  const p = scheme.paramPrefix;
  const stamp = o.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261130T101500Z
  const day = stamp.slice(0, 8);
  const scope = [day, scheme.region, scheme.service, scheme.request].join('/');
  const params = {};
  params[p + 'Algorithm'] = scheme.algorithm;
  params[p + 'Credential'] = o.keyId + '/' + scope;
  params[p + 'Date'] = stamp;
  params[p + 'Expires'] = String(o.seconds);
  params[p + 'SignedHeaders'] = 'host';
  const query = Object.keys(params).sort().map(function (k) {
    return uriEncode_(k) + '=' + uriEncode_(params[k]);
  }).join('&');
  const path = o.path.split('/').map(uriEncode_).join('/');
  const canonical = [o.method, path, query, 'host:' + o.host, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = [scheme.algorithm, stamp, scope, sha256Hex_(asciiBytes_(canonical))].join('\n');
  let key = hmacSha256_(asciiBytes_(scheme.keyPrefix + o.secret), day);
  [scheme.region, scheme.service, scheme.request].forEach(function (part) { key = hmacSha256_(key, part); });
  const signature = hmacSha256_(key, toSign).map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  return 'https://' + o.host + path + '?' + query + '&' + p + 'Signature=' + signature;
}

/** HMAC-SHA256 of text with key (bytes), as Apps Script's signed bytes. */
function hmacSha256_(key, text) {
  return Utilities.computeHmacSha256Signature(asciiBytes_(text), key);
}

/** The bytes of an ASCII text (everything signed here is ASCII). */
function asciiBytes_(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 127) throw new Error('Not ASCII: ' + text);
    bytes.push(c);
  }
  return bytes;
}

/** Percent-encodes all but A–Z a–z 0–9 - . _ ~ (RFC 3986), as V4 signing wants. */
function uriEncode_(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}
