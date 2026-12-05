// The Cloud Run job's entry point. The Asset Manager starts it with FILE_IDS set to the videos to
// probe, and TARGET saying where the results go:
//   sheet (default): the videos in "Video Inbox" not probed yet. Each video's results go to its row,
//          and its "Probe status" says when it was probed, or why it could not be.
//   drive: videos in the production folders without stored results (Video → Analysera videor utan
//          metadata). As each is done, its Path in "Video Assets" (ASSETS_SHEET) turns black.
// Either way, the results are also stored on each file as Drive properties (properties.js), so they
// go with it wherever it is moved.
// The job fails if any video failed.
//
// Settings (environment variables): SPREADSHEET_ID (set when deploying), FILE_IDS and TARGET (set
// per run), SHEET_NAME (default "Video Inbox"), TIME_ZONE (default Europe/Stockholm).
'use strict';
const { probeFile } = require('./probe');
const { googleApi, driveDownloadUrl } = require('./google');
const { toProperties } = require('./properties');

const STATUS_HEADER = 'Probe status';

/** "2026-11-21 17:02" in timeZone. */
function stamp(date, timeZone) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(date);
}

/** Probe results for the log: the values in column order, the duration (a fraction of a day) as h:mm:ss. */
function logLine(values) {
  return Object.keys(values).map((k) => {
    const v = values[k];
    if (k !== 'Duration' || typeof v !== 'number') return v;
    const t = Math.round(v * 86400);
    const pad = (n) => String(n).padStart(2, '0');
    return `${Math.floor(t / 3600)}:${pad(Math.floor(t / 60) % 60)}:${pad(t % 60)}`;
  }).join(' | ');
}

/** The Drive file IDs this task probes: task i takes every ID at a position that is i modulo the count. */
function taskFileIds(env) {
  const ids = String(env.FILE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const index = Number(env.CLOUD_RUN_TASK_INDEX || 0);
  const count = Number(env.CLOUD_RUN_TASK_COUNT || 1);
  return ids.filter((_, i) => i % count === index);
}

/**
 * Probes ids one after the other and stores each result on the file as Drive properties; returns
 * how many failed. deps: api (googleApi()), progress (optional: a mark(fileId) from api.textBlack,
 * turning the video's Path in Video Assets black as it is done), run, now.
 */
async function probeToDrive(ids, { api, progress, run, now = () => new Date() }) {
  let failed = 0;
  for (const id of ids) {
    try {
      const { values } = await probeFile({ url: driveDownloadUrl(id), token: await api.token(), run });
      await api.setFileProperties(id, toProperties(values, now()));
      console.log(`Probed ${id} (stored on the file): ${logLine(values)}`);
      // Live progress in the sheet; the results are on the file either way.
      if (progress) {
        try {
          await progress(id);
        } catch (e) {
          console.warn(`Probed ${id}, but could not mark it in the sheet: ${e.message}`);
        }
      }
    } catch (e) {
      failed++;
      console.error(`Failed to probe ${id}: ${e.message}`);
    }
  }
  return failed;
}

/**
 * Probes ids one after the other and writes each result; returns how many failed.
 * deps: api (googleApi()), sheet { spreadsheetId, sheetName }, timeZone, run, now.
 */
async function probeAll(ids, { api, sheet, timeZone = 'Europe/Stockholm', run, now = () => new Date() }) {
  const write = api.sheetRow(sheet);
  let failed = 0;
  for (const id of ids) {
    try {
      await write(id, { [STATUS_HEADER]: 'Probing' });
      const { values } = await probeFile({ url: driveDownloadUrl(id), token: await api.token(), run });
      const when = now();
      await write(id, Object.assign({}, values, { [STATUS_HEADER]: 'Probed ' + stamp(when, timeZone) }));
      console.log(`Probed ${id}: ${logLine(values)}`);
      // The results also go on the file. If that fails, the video is still probed (the sheet has the
      // results, and moving it stores them again): logged, not an error.
      try {
        await api.setFileProperties(id, toProperties(values, when));
      } catch (e) {
        console.warn(`Probed ${id}, but could not store the results on the file: ${e.message}`);
      }
    } catch (e) {
      failed++;
      console.error(`Failed to probe ${id}: ${e.message}`);
      try {
        await write(id, { [STATUS_HEADER]: 'Error: ' + e.message.slice(0, 300) });
      } catch (e2) {
        console.error(`Could not write the error for ${id}: ${e2.message}`);
      }
    }
  }
  return failed;
}

/**
 * Asks the Asset Manager to validate Video Inbox now (its web endpoint, apps/video-assets/src/
 * webApp.js), so the Action dropdowns follow the results within seconds instead of at the asset
 * watcher's next run. VALIDATE_URL and VALIDATE_SECRET (from Secret Manager) say where and how;
 * without them, or when the call fails, the watcher validates as before: this only logs.
 * Resolves what happened, for the log and the tests.
 */
async function askToValidate(env, { fetchFn = fetch, timeoutMs = 90000 } = {}) {
  const url = String(env.VALIDATE_URL || '').trim();
  const secret = String(env.VALIDATE_SECRET || '').trim();
  if (!url || !secret) return 'not set up';
  try {
    // Apps Script answers a POST with a redirect to the result, which fetch follows.
    const res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, action: 'validate' }), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch (e) { /* an error page */ }
    if (!res.ok || !answer || !answer.ok) {
      const why = answer && answer.error ? answer.error : `${res.status} ${text.replace(/\s+/g, ' ').slice(0, 200)}`;
      console.warn(`The Asset Manager did not validate (${why}); the watcher will`);
      return 'refused: ' + why;
    }
    const what = answer.busy ? 'busy, the watcher will validate' : answer.validated ? 'validated' : 'nothing new to validate';
    console.log('Asked the Asset Manager to validate: ' + what);
    return what;
  } catch (e) {
    console.warn(`The Asset Manager could not be asked to validate (${e.message}); the watcher will`);
    return 'failed: ' + e.message;
  }
}

async function main(env) {
  const toDrive = env.TARGET === 'drive';
  const missing = (toDrive ? ['FILE_IDS'] : ['SPREADSHEET_ID', 'FILE_IDS']).filter((k) => !env[k]);
  if (missing.length) throw new Error('Not set: ' + missing.join(', '));
  const ids = taskFileIds(env);
  console.log(`Task ${env.CLOUD_RUN_TASK_INDEX || 0}: ${ids.length} video(s) to ${toDrive ? 'Drive properties' : 'the sheet'}, ` +
    `requested by ${env.REQUESTED_BY || 'unknown'}`);
  const api = googleApi();
  const failed = toDrive ? await probeToDrive(ids, {
    api,
    progress: env.SPREADSHEET_ID
      ? api.textBlack({ spreadsheetId: env.SPREADSHEET_ID, sheetName: env.ASSETS_SHEET || 'Video Assets', header: 'Path' })
      : null,
  }) : await probeAll(ids, {
    api,
    sheet: { spreadsheetId: env.SPREADSHEET_ID, sheetName: env.SHEET_NAME || 'Video Inbox' },
    timeZone: env.TIME_ZONE || 'Europe/Stockholm',
  });
  // The inbox's results are in the sheet: have them validated now (the dropdowns follow).
  if (!toDrive) await askToValidate(env);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main(process.env).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { STATUS_HEADER, stamp, logLine, taskFileIds, probeAll, probeToDrive, askToValidate, main };
