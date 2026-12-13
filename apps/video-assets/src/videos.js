// Drive "Video" folder -> the "Video Assets" sheet.
// Lists every video in the folder (VIDEO_FOLDER_ID) and its subfolders, sorted by folder path and
// name. The list is rebuilt on every run: columns A-F come from Drive, and Recipient status (H, see
// recipients.js) moves along with its video, matched by Drive file ID. A video gone
// from Drive loses its row. The Action dropdown (G) sends a clip to a recipient, such as Playout, or
// deletes it (actions.js). Then I-P, from the file: its Intention, and what a supplier delivered it
// with through the ingest API (empty for files uploaded by hand). The note on the name holds the
// probe results stored on the file (mediaProbe.js), a line each: no technical columns here.

const VIDEO_SHEET_NAME = 'Video Assets';
// Drive file ID, Name, Drive modified, Size, Path, Duration (A-F, from Drive), then Action (G, a
// dropdown holding no value of its own) and Recipient status (H, kept with its video):
// videoAssetHeaders_() in recipients.js. A recipient's job finds its rows by column A and the status
// column by header.
const VIDEO_DRIVE_HEADERS = ['Drive file ID', 'Name', 'Drive modified', 'Size', 'Path', 'Duration'];
// I-P: the clip's intention (sesport.intention) and its delivery's metadata (DELIVERY_FIELDS, inbox.js).
const VIDEO_DELIVERY_HEADERS = [INTENTION_HEADER].concat(DELIVERY_FIELDS);

/** Whether a Drive file is a video: video/…, or MXF, which Drive calls application/mxf. */
function isVideoFile_(mimeType) {
  return /^video\//.test(mimeType || '') || mimeType === 'application/mxf';
}

/** Menu: Video → Lista videor i Google Drive. */
function listDriveVideos() {
  const videoFolder = DriveApp.getFolderById(requiredProperty_('VIDEO_FOLDER_ID'));
  // Recipient status belongs to its video; read by header, so it also survives a change of layout.
  // A recipient's former own column (e.g. DMC-status) carries over, with its name put first.
  const formers = [];
  recipients_().forEach(function (r) {
    (r.formerHeaders || []).forEach(function (h) { formers.push({ header: h, prefix: r.label + ': ' }); });
  });
  const kept = keptColumnsByHeader_(getOrCreateSheet_(VIDEO_SHEET_NAME),
    [RECIPIENT_STATUS_HEADER].concat(formers.map(function (f) { return f.header; })));
  const statusOf = function (id) {
    const values = kept[id] || [];
    if (String(values[0] || '') !== '') return String(values[0]);
    for (let i = 0; i < formers.length; i++) {
      const v = String(values[i + 1] || '');
      if (v) return v.indexOf(formers[i].prefix) === 0 ? v : formers[i].prefix + v;
    }
    return '';
  };
  const headers = videoAssetHeaders_();
  const sheet = getOrCreateSheet_(VIDEO_SHEET_NAME, headers);
  clearColumnsAfter_(sheet, headers.length);
  const found = listDriveFiles_(videoFolder, '').filter(function (f) { return isVideoFile_(f.mimeType); });
  found.sort(function (a, b) { return a.relPath.localeCompare(b.relPath); });
  // Duration in whole seconds, as a Sheets duration (shown as h:mm:ss, and summable): the probed one
  // stored on the file (mediaProbe.js), else Drive's; '' when neither is known (Drive has none for MXF).
  let details = {};
  try {
    details = driveFolderDetails_(videoFolder); // inbox.js: properties and description, one request per folder
  } catch (e) {
    console.log('Stored durations and metadata not read: ' + e.message);
  }
  const stored = {};
  Object.keys(details).forEach(function (id) { stored[id] = details[id].properties; });
  const durations = driveVideoDurationsMs_(found.map(function (f) { return f.id; }));
  const rows = found.map(function (f) { return [f.id, f.name, f.modified, String(f.size), folderPath_(f.relPath)]; });

  // Plain text, so the timestamps stay as written; then the durations, as durations.
  const lastRow = sheet.getLastRow();
  const durationCol = VIDEO_DRIVE_HEADERS.indexOf('Duration') + 1;
  writeTextRows_(sheet, rows, durationCol - 1);
  writeKeptColumns_(sheet, durationCol, 1, found.map(function (f) {
    const seconds = (stored[f.id] || {})[PROBE_PROPERTY_KEYS.Duration];
    if (seconds !== undefined && seconds !== '') return [durationDays_(Number(seconds))];
    const ms = durations[f.id];
    return [ms == null ? '' : durationDays_(Math.floor(ms / 1000))];
  }), lastRow, { formats: { 0: durationFormat_() } });
  // Each file's modified time links to its preview in Drive (the name carries notes; see validation.js).
  writeLinkedCells_(sheet, 2, 3, found.map(function (f) { return { text: f.modified, url: driveFileUrl_(f.id) }; }));
  // G: the Action dropdown, empty (the old checkboxes go); H: each video's Recipient status.
  writeKeptColumns_(sheet, ACTION_COL, 2, found.map(function (f) { return ['', statusOf(f.id)]; }), lastRow, { text: [1] });
  // I-P: the intention and the delivery's metadata, as text, kept short so each row stays one line
  // (shortDeliveryCells_); a cell cut short carries the whole value as its note.
  const width = VIDEO_DELIVERY_HEADERS.length;
  const delivery = found.map(function (f) {
    const full = [((details[f.id] || {}).properties || {})[INTENTION_PROPERTY] || ''].concat(deliveryCells_(details[f.id]));
    return { full: full, shown: shortDeliveryCells_(full, (details[f.id] || {}).properties || {}) };
  });
  writeKeptColumns_(sheet, ACTION_COL + 2, width, delivery.map(function (d) { return d.shown; }), lastRow,
    { text: VIDEO_DELIVERY_HEADERS.map(function (h, i) { return i; }) });
  if (found.length) {
    sheet.getRange(2, ACTION_COL + 2, found.length, width).setNotes(delivery.map(function (d) {
      return d.full.map(function (v, c) { const all = String(v || '').trim(); return all && all !== d.shown[c] ? all : ''; });
    }));
  }
  if (lastRow > found.length + 1) sheet.getRange(found.length + 2, ACTION_COL + 2, lastRow - found.length - 1, width).clearNote();
  setVideoActionDropdowns_(sheet, found.length, lastRow);
  // The name's note: the stored probe results, a line each.
  if (found.length) sheet.getRange(2, 2, found.length, 1).setNotes(found.map(function (f) { return [technicalNote_(stored[f.id])]; }));
  if (lastRow > found.length + 1) sheet.getRange(found.length + 2, 2, lastRow - found.length - 1, 1).clearNote();
  // Path in dark grey for a video without stored probe results (Video → Analysera videor utan
  // metadata fills them in), black for one with them.
  const pathCol = VIDEO_DRIVE_HEADERS.indexOf('Path') + 1;
  if (found.length) {
    sheet.getRange(2, pathCol, found.length, 1).setFontColors(found.map(function (f) {
      return [(stored[f.id] || {})[PROBED_PROPERTY] ? null : VALIDATION_COLORS.greyText];
    }));
  }
  if (lastRow > found.length + 1) sheet.getRange(found.length + 2, pathCol, lastRow - found.length - 1, 1).setFontColor(null);
  toast_('Listade ' + found.length + ' videor från Drive', 'Video');
}

const SHORT_TITLE_LENGTH = 15;

/**
 * What Video Assets shows of a clip's I-P values (full: Intention, then DELIVERY_FIELDS' values;
 * properties: its Drive properties): Title its first 15 characters and "...", Rights only its
 * dates, Description its first line. The rest as they are.
 */
function shortDeliveryCells_(full, properties) {
  const shown = full.map(function (v) { return String(v == null ? '' : v); });
  const at = function (h) { return VIDEO_DELIVERY_HEADERS.indexOf(h); };
  shown[at('Title')] = shortText_(shown[at('Title')], SHORT_TITLE_LENGTH);
  if (properties['sesport.delivery']) shown[at('Rights')] = rightsDates_(properties);
  shown[at('Description')] = firstLine_(shown[at('Description')]);
  return shown;
}

/** text trimmed, and if longer than max characters, its first max and "...". */
function shortText_(text, max) {
  const chars = Array.from(String(text || '').trim()); // whole characters, also outside the BMP
  return chars.length > max ? chars.slice(0, max).join('').trimEnd() + '...' : chars.join('');
}

/** A text's first line that is not empty, trimmed ('' for none): what a one-line cell shows. */
function firstLine_(text) {
  return String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
}

/**
 * The probe results stored on a file (properties, mediaProbe.js) as the note on its name in Video
 * Assets: "Duration: 0:01:30", "Frame rate: 50" … a line each, in Video Inbox's column order, then
 * when it was probed; '' when it has none.
 */
function technicalNote_(properties) {
  const p = properties || {};
  if (!p[PROBED_PROPERTY]) return '';
  const lines = Object.keys(PROBE_PROPERTY_KEYS).map(function (h) {
    const v = p[PROBE_PROPERTY_KEYS[h]];
    if (v === undefined || v === '') return '';
    if (h === 'Duration') {
      const s = Number(v);
      const pad = function (x) { return String(x).padStart(2, '0'); };
      return `${h}: ${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
    }
    return `${h}: ${v}`;
  }).filter(Boolean);
  return lines.concat(['Probed: ' + p[PROBED_PROPERTY]]).join('\n');
}

/**
 * The Action dropdown (G) on every listed video (rows 2 .. count + 1): a choice per recipient, and
 * Delete; none below, down to oldLastRow.
 */
function setVideoActionDropdowns_(sheet, count, oldLastRow) {
  if (count) {
    const choices = recipients_().map(function (r) { return r.choice; }).concat([DELETE_CHOICE]);
    const rule = SpreadsheetApp.newDataValidation().requireValueInList(choices, true).setAllowInvalid(false).build();
    // Clearing first takes away the checkboxes column G held before it was Action.
    sheet.getRange(2, ACTION_COL, count, 1).clearDataValidations()
      .setDataValidations(Array.from({ length: count }, function () { return [rule]; }));
  }
  if (oldLastRow > count + 1) sheet.getRange(count + 2, ACTION_COL, oldLastRow - count - 1, 1).clearDataValidations();
}
