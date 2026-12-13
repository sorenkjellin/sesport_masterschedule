// The Inbox folder (WATCH_FOLDER_ID) -> the "Video Inbox" and "Image Inbox" tabs.
// When the asset watcher finds new files in Inbox/Video, it lists everything in Inbox/Video (and
// its subfolders) in "Video Inbox"; new files in Inbox/Images likewise refresh "Image Inbox". This
// happens before the mail goes out, and the mail links to each tab that was updated.
// Inkorg → Uppdatera inkorgarna refreshes both by hand, e.g. after files were moved away or deleted
// (the watcher only notices new files).
// Like "Video Assets", a tab is rebuilt on every run, sorted by name. Every file is
// listed, whatever its type, so nothing in the inbox is hidden.

// Each Inbox subfolder that is listed, the tab it is listed in, whether to look up durations, and
// the Script Property of the production folder its files are moved to (actions.js).
const INBOX_LISTS = [
  { folder: 'Video', sheet: 'Video Inbox', duration: true, probe: true, production: 'VIDEO_FOLDER_ID' }, // mediaProbe.js
  { folder: 'Images', sheet: 'Image Inbox', duration: false, production: 'IMAGES_FOLDER_ID' },
];
// The inbox folders are flat, so no path: the name says it all. Action is the dropdown of
// actions.js; it holds no value of its own. Image Inbox: A-E as here.
const INBOX_HEADERS = ['Drive file ID', 'Name', 'Drive modified', 'Action', 'Size'];
// Video Inbox has Intention (D) before Action (E): what the clip is for, one of the Video Profiles
// (column A), which it is validated against (validation.js). A dropdown of them, though any text is
// kept. It is stored on the file (Drive property sesport.intention): set by the ingest API from the
// supplier's delivery, or by choosing one here (handleEdit), and read back on every rebuild.
const VIDEO_INBOX_HEADERS = ['Drive file ID', 'Name', 'Drive modified', 'Intention', 'Action', 'Size'];
const INTENTION_HEADER = 'Intention';
const INTENTION_PROPERTY = 'sesport.intention';
// What a supplier delivered a clip with through the ingest API (docs/ingest-api.md), from the file's
// Drive properties (sesport.supplier …) and its Drive description, is in the note on its name, a
// line each, after the validation's "Approved for: …" (validation.js). None for files uploaded by hand.
const DELIVERY_FIELDS = ['Supplier', 'Title', 'Sport', 'League', 'Rights', 'Editor', 'Description'];

/** The columns before the probe's in an inbox list's tab. */
function inboxHeaders_(list) {
  return list.probe ? VIDEO_INBOX_HEADERS : INBOX_HEADERS;
}

/** Menu: Inkorg → Uppdatera inkorgarna. Lists both Inbox subfolders. */
function refreshInboxLists() {
  const results = listInboxes_(INBOX_LISTS.map(function (l) { return l.folder; }));
  toast_(results.map(function (r) {
    if (r.error) return `${r.sheet}: ${r.error}`;
    let text = `${r.sheet}: ${r.count} filer`;
    if (r.probe && r.probe.started) text += ` (${r.probe.started} analyseras)`;
    if (r.probe && r.probe.error) text += ` (analysen startade inte: ${r.probe.error})`;
    return text;
  }).join(', '), 'Inkorg');
}

/**
 * Lists the Inbox subfolders named in folderNames (as in INBOX_LISTS) in their tabs. Returns one
 * result per tab: { sheet, count, url } when it was rebuilt, { sheet, error } when it was not (the
 * subfolder is missing or listing failed). One tab failing does not stop the other.
 */
function listInboxes_(folderNames) {
  const inbox = DriveApp.getFolderById(requiredProperty_('WATCH_FOLDER_ID'));
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  return INBOX_LISTS.filter(function (l) { return folderNames.indexOf(l.folder) >= 0; }).map(function (l) {
    try {
      const found = inbox.getFoldersByName(l.folder);
      if (!found.hasNext()) return { sheet: l.sheet, error: `ingen mapp "${l.folder}" i "${inbox.getName()}"` };
      const listed = listInboxFolder_(found.next(), l);
      return { sheet: l.sheet, count: listed.count, probe: listed.probe,
               url: ss.getUrl() + '#gid=' + ss.getSheetByName(l.sheet).getSheetId() };
    } catch (e) {
      return { sheet: l.sheet, error: e.message };
    }
  });
}

/** The lines the watcher's mail gets about the inbox tabs (results of listInboxes_), or ''. */
function inboxMailNote_(results) {
  const done = results.filter(function (r) { return !r.error; });
  const failed = results.filter(function (r) { return r.error; });
  const lines = [];
  if (done.length) {
    lines.push(`Updated in ${SpreadsheetApp.getActiveSpreadsheet().getName()}:`);
    done.forEach(function (r) {
      let line = `  ${r.sheet} (${r.count} file${r.count === 1 ? '' : 's'}): ${r.url}`;
      if (r.probe && r.probe.started) {
        line += ` (probing ${r.probe.started} video${r.probe.started === 1 ? '' : 's'}; the results appear in the tab)`;
      }
      lines.push(line);
    });
  }
  done.filter(function (r) { return r.probe && r.probe.error; }).forEach(function (r) {
    lines.push(`The videos in ${r.sheet} could not be probed: ${r.probe.error}`);
  });
  failed.forEach(function (r) { lines.push(`${r.sheet} could not be updated: ${r.error}`); });
  return lines.join('\n');
}

/**
 * Rebuilds list.sheet from the files in folder and its subfolders, and for a list with probe,
 * starts probing the videos not probed yet. Returns { count } (files listed), with probe: the result
 * of startProbes_ for such a list.
 *
 * In a list with probe, Duration is one of the probe columns: the probe writes it for every video
 * (Drive has none for MXF). Until then it shows Drive's duration, if any. It is a Sheets duration
 * (whole seconds, shown as h:mm:ss), so durations can be summed.
 */
function listInboxFolder_(folder, list) {
  // Video Inbox: the probe's columns (G-Q), then Ready for edit (R, player.js).
  const kept = list.probe ? PROBE_HEADERS.concat([READY_HEADER]) : [];
  const first = inboxHeaders_(list);
  const headers = first.concat(list.probe ? kept : list.duration ? ['Duration'] : []);
  // The probe columns belong to their video, so they move with it (by Drive file ID). They are
  // read by header, before the header row is rewritten, so they survive a change of layout.
  const keptValues = kept.length ? keptColumnsByHeader_(getOrCreateSheet_(list.sheet), kept, ['Duration']) : {};
  const sheet = getOrCreateSheet_(list.sheet, headers);
  clearColumnsAfter_(sheet, headers.length);
  const oldLastRow = sheet.getLastRow();
  const found = listDriveFiles_(folder, '');
  found.sort(function (a, b) { return a.relPath.localeCompare(b.relPath); });
  // Drive's duration in whole seconds, as a Sheets duration; '' for a file that is not a video, an
  // MXF, or one Drive has not processed yet.
  const durations = list.duration ? driveVideoDurationsMs_(found.map(function (f) { return f.id; })) : {};
  const driveDuration = function (f) { return durations[f.id] == null ? '' : durationDays_(Math.floor(durations[f.id] / 1000)); };
  // Video: each file's intention and delivery metadata, from Drive. A failure to read them leaves
  // them out; the list itself is fine.
  let details = {};
  if (list.probe) {
    try {
      details = driveFolderDetails_(folder);
    } catch (e) {
      console.log('Intentions and delivery metadata not read: ' + e.message);
    }
  }
  const rows = found.map(function (f) {
    const row = list.probe
      ? [f.id, f.name, f.modified, ((details[f.id] || {}).properties || {})[INTENTION_PROPERTY] || '', '', String(f.size)]
      : [f.id, f.name, f.modified, '', String(f.size)];
    if (list.duration && !list.probe) row.push(driveDuration(f));
    return row;
  });
  writeTextRows_(sheet, rows, list.probe ? first.length : headers.length);
  // The rows of files that are gone: nothing of them may stay (notes and colours included).
  clearRows_(sheet, rows.length + 2, oldLastRow);
  // Each file's modified time links to its preview in Drive (the name carries the validation's note).
  writeLinkedCells_(sheet, 2, 3, found.map(function (f) { return { text: f.modified, url: driveFileUrl_(f.id) }; }));
  if (!list.probe) {
    // Images are not validated: each can go to any Images subfolder.
    const names = productionFolderNames_(list);
    setActionDropdowns_(sheet, found.map(function () { return names; }), oldLastRow);
    return { count: rows.length };
  }
  // Video: the dropdowns follow validation (validation.js); here only the rows that are gone lose theirs.
  setActionDropdowns_(sheet, [], oldLastRow);

  const durationAt = kept.indexOf('Duration');
  const statusAt = kept.indexOf('Probe status');
  const readyAt = kept.indexOf(READY_HEADER);
  const keptRows = found.map(function (f) {
    const r = (keptValues[f.id] || kept.map(function () { return ''; })).slice();
    // Read as displayed (h:mm:ss, or an older timecode h:mm:ss:ff) and stored as a duration again.
    r[durationAt] = parseDuration_(r[durationAt]);
    if (r[durationAt] === '') r[durationAt] = driveDuration(f);
    // A file ffprobe should not look at says so, and can only be deleted (actions.js).
    if (!isProbeable_(f.mimeType) && !String(r[statusAt]).trim()) r[statusAt] = NOT_A_VIDEO;
    return r;
  });
  const formats = {};
  formats[durationAt] = durationFormat_();
  writeKeptColumns_(sheet, first.length + 1, kept.length, keptRows, oldLastRow,
    { text: [statusAt, readyAt], formats: formats });
  // The name's note: the delivery's metadata (validation puts "Approved for: …" before it).
  if (found.length) {
    sheet.getRange(2, 2, found.length, 1).setNotes(found.map(function (f) { return [deliveryNote_(details[f.id])]; }));
  }
  const statuses = keptRows.map(function (r) { return r[statusAt]; });
  const probe = startProbes_(sheet, found, statuses);
  // Every video whose Ready for edit is empty gets its proxy for the player (player.js), as every
  // video whose Probe status is empty is probed: new ones at once, and clearing the cell tries again.
  probe.proxies = startInboxProxies_(sheet, found, keptRows.map(function (r) { return r[readyAt]; }));
  // The rows have moved, and their marks with them: validate again (validation.js). A failure here
  // is logged, not reported as the tab failing: the list itself is fine.
  try {
    validateVideoInbox_();
  } catch (e) {
    console.log('Validation failed: ' + e.message);
  }
  return { count: rows.length, probe: probe };
}

/**
 * The Drive properties and description of every file in folder and its subfolders, by file ID:
 * { properties, description }. One Drive request per folder (per 1000 files).
 */
function driveFolderDetails_(folder, out) {
  out = out || {};
  let pageToken;
  do {
    const res = Drive.Files.list({
      q: `'${folder.getId()}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, properties, description)',
      pageSize: 1000, pageToken: pageToken,
      corpora: 'allDrives', supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    (res.files || []).forEach(function (f) { out[f.id] = { properties: f.properties || {}, description: f.description || '' }; });
    pageToken = res.nextPageToken;
  } while (pageToken);
  const subs = folder.getFolders();
  while (subs.hasNext()) driveFolderDetails_(subs.next(), out);
  return out;
}

/**
 * A delivered file's metadata, in DELIVERY_FIELDS' order, from its details (driveFolderDetails_);
 * all '' for a file that was not delivered through the ingest API. Video Assets' columns I-P.
 */
function deliveryCells_(details) {
  const p = (details && details.properties) || {};
  if (!p['sesport.delivery']) return DELIVERY_FIELDS.map(function () { return ''; });
  return [p['sesport.supplier'] || '', p['sesport.title'] || '', p['sesport.sport'] || '', p['sesport.league'] || '',
    rightsText_(p), p['sesport.editor'] || '', details.description || ''];
}

/**
 * A delivered file's metadata (DELIVERY_FIELDS) a line each ("Title: …"), empty ones left out; ''
 * for a file that was not delivered through the ingest API. The note on its name in Video Inbox.
 */
function deliveryNote_(details) {
  const values = deliveryCells_(details);
  return DELIVERY_FIELDS.map(function (h, i) { return values[i] ? `${h}: ${values[i]}` : ''; })
    .filter(Boolean).join('\n');
}

/**
 * A delivered file's rights on one line: "SE, NO · linear, streaming · 2026-12-05 – 2027-05-31",
 * "All" when nothing limits them. Left out means all (docs/ingest-api/supplier-guide.md).
 */
function rightsText_(p) {
  const list = function (s) { return String(s || '').split(',').filter(Boolean).join(', '); };
  const territories = list(p['sesport.territories']);
  const platforms = list(p['sesport.platforms']);
  const from = p['sesport.rightsFrom'] || '';
  const to = p['sesport.rightsTo'] || '';
  if (!territories && !platforms && !from && !to) return 'All';
  return [territories || 'all territories', platforms || 'all platforms', rightsDates_(p)].join(' · ');
}

/** Only the dates of a delivered file's rights: "2026-12-05 – 2027-05-31", "from …", "until …" or "no time limit". */
function rightsDates_(p) {
  const from = p['sesport.rightsFrom'] || '';
  const to = p['sesport.rightsTo'] || '';
  return from && to ? `${from} – ${to}` : from ? `from ${from}` : to ? `until ${to}` : 'no time limit';
}

/**
 * For the watcher's mail: gives each new file delivered through the ingest API lines saying who
 * delivered it and what it is (file.details, shown by newFilesEmailBody_). A file whose details
 * cannot be read is mailed about as before.
 */
function addDeliveryDetails_(newFiles) {
  newFiles.forEach(function (f) {
    if (!f.id) return;
    try {
      const p = Drive.Files.get(f.id, { fields: 'properties', supportsAllDrives: true }).properties || {};
      if (!p['sesport.delivery']) return;
      f.details = [
        `Delivered by: ${p['sesport.supplier'] || '?'} (${p['sesport.externalId'] || p['sesport.delivery']})`,
        `Title: ${p['sesport.title'] || ''}`,
        `Sport: ${[p['sesport.sport'], p['sesport.league']].filter(Boolean).join(', ')}`,
      ];
    } catch (e) {
      console.log(`No delivery details for ${f.name}: ${e.message}`);
    }
  });
}
