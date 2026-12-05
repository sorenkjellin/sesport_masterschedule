// Video validation: whether each probed video in "Video Inbox" meets the profile of its intention.
//
// "Video Profiles" has a row per profile: its name (an intention) in column A, then rules under
// headers that name Video Inbox columns. "Min <column>" and "Max <column>" are limits (Max duration,
// Min MBit, Max Mbit); other headers must match a Video Inbox header (Frame rate, Codec, Audio …).
// Upper and lower case do not matter. A rule is a value, or values separated by "/" ("8/10",
// "none / stereo (2 ch)"); in text, * stands for any text ("ProRes 422*" allows ProRes 422, 422 HQ,
// 422 LT …); an empty cell allows anything. Profiles can be added at any time.
//
// A video's Intention (column D, inbox.js) says what it is for: one of the profiles, chosen from a
// dropdown of them (any text is kept, with a warning). It is validated against that profile only.
// In "Video Inbox":
//   an intention that is no profile (or none): the Intention cell is light red, with the note
//     "Missing valid intention", and the video can only be deleted;
//   a probed video that meets its profile: the first line of the note on its name says
//     "Approved for: <intention>" (the delivery's metadata follows, inbox.js), and it may go to any
//     Video subfolder;
//   a probed video that does not: the row is greyed out, and the cells that make it fail are light
//     red, with a note saying what the profile requires: "Frame rate should be 50",
//     "Max Mbit is 40"; it can only be deleted.
//
// It also sets each video's Action dropdown (actions.js) and the Intention dropdowns.
//
// Runs when Video Inbox is rebuilt, when a profile or an intention is edited (handleEdit), from
// Inkorg → Validera videor, and from the asset watcher's runs (every minute, to pick up new probe
// results), which only validate when something changed since the last validation (validateIfChanged_).

const PROFILES_SHEET = 'Video Profiles';
// The Script Property holding the fingerprint of what was last validated (validationFingerprint_).
const VALIDATION_STATE_KEY = 'VALIDATION_FINGERPRINT';
const VALIDATION_COLORS = { greyBackground: '#efefef', greyText: '#666666', red: '#f4cccc' };
const APPROVED_PREFIX = 'Approved for: ';
const MISSING_INTENTION = 'Missing valid intention';

/** Menu: Inkorg → Validera videor. */
function validateVideoInbox() {
  const r = validateVideoInbox_();
  toast_(r.skipped ? r.skipped
    : `${r.approved} godkända, ${r.failed} underkända, ${r.noIntention} utan giltig avsikt, ${r.unprobed} ej analyserade`, 'Validering');
}

/** The intention a video is approved for, from the note on its name; '' when it is not. */
function approvedFor_(note) {
  const first = String(note || '').split('\n')[0];
  return first.indexOf(APPROVED_PREFIX) === 0 ? first.slice(APPROVED_PREFIX.length).trim() : '';
}

/**
 * The note on a video's name: "Approved for: <intention>" when approved, then the delivery's
 * metadata (inbox.js), after an empty line.
 */
function nameNote_(approved, metadata) {
  const parts = [];
  if (approved) parts.push(APPROVED_PREFIX + approved);
  if (metadata) parts.push(metadata);
  return parts.join('\n\n');
}

/** The delivery's metadata in a name's note (what nameNote_ put after the approval). */
function metadataOfNote_(note) {
  const text = String(note || '');
  if (!/^Approved for:/.test(text)) return text;
  const at = text.indexOf('\n\n');
  return at < 0 ? '' : text.slice(at + 2);
}

/** The profile (of readProfiles_) named intention, ignoring case and spaces around it, or null. */
function profileFor_(profiles, intention) {
  const name = String(intention || '').trim().toLowerCase();
  if (!name) return null;
  return profiles.list.filter(function (p) { return p.name.toLowerCase() === name; })[0] || null;
}

/**
 * Validates every probed video in Video Inbox against its intention's profile and marks the
 * results. Returns { approved, failed, noIntention, unprobed } counts, or { skipped: why } when there
 * is nothing to do.
 */
function validateVideoInbox_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const inbox = ss.getSheetByName('Video Inbox');
  const profileSheet = ss.getSheetByName(PROFILES_SHEET);
  if (!inbox || inbox.getLastRow() < 2) return { skipped: 'Video Inbox är tom' };
  if (!profileSheet) return { skipped: `Ingen flik "${PROFILES_SHEET}"` };
  const width = inbox.getLastColumn();
  const headers = inbox.getRange(1, 1, 1, width).getDisplayValues()[0].map(function (h) { return String(h).trim(); });
  const intentionCol = headers.indexOf(INTENTION_HEADER);
  if (intentionCol < 0) return { skipped: 'Video Inbox har ingen kolumn "Intention": uppdatera inkorgarna' };
  // What is validated now, so the watcher can tell when there is something new (validateIfChanged_).
  const fingerprint = validationFingerprint_();

  const n = inbox.getLastRow() - 1;
  const profiles = readProfiles_(profileSheet, headers);
  const cells = readCells_(inbox.getRange(2, 1, n, width));
  const nameCol = headers.indexOf('Name');
  const statusCol = headers.indexOf('Probe status');
  const oldNotes = nameCol >= 0 ? inbox.getRange(2, nameCol + 1, n, 1).getNotes() : [];

  // The Action dropdown (actions.js): an approved video may go to any Video subfolder, or be
  // deleted; anything else that is done (failed, no valid intention, not probeable, not a video)
  // can only be deleted.
  let folders = [];
  try {
    folders = productionFolderNames_(INBOX_LISTS.filter(function (l) { return l.probe; })[0]);
  } catch (e) {
    console.log('No Video subfolders for the Action dropdowns: ' + e.message);
  }
  const backgrounds = [];
  const fontColors = [];
  const notes = [];
  const choices = [];
  const counts = { approved: 0, failed: 0, noIntention: 0, unprobed: 0 };
  cells.forEach(function (row, r) {
    const bg = row.map(function () { return null; });
    const fc = row.map(function () { return null; });
    const nt = row.map(function () { return ''; });
    backgrounds.push(bg); fontColors.push(fc); notes.push(nt);
    const metadata = nameCol >= 0 ? metadataOfNote_(oldNotes[r][0]) : '';
    if (nameCol >= 0) nt[nameCol] = metadata;
    const status = row[statusCol].text;
    if (/^(Error|Not a video)/.test(status)) { choices.push([DELETE_CHOICE]); counts.unprobed++; return; }
    const profile = profileFor_(profiles, row[intentionCol].text);
    if (!profile) {
      bg[intentionCol] = VALIDATION_COLORS.red;
      nt[intentionCol] = MISSING_INTENTION;
      choices.push([DELETE_CHOICE]);
      counts.noIntention++;
      return;
    }
    if (!/^Probed/.test(status)) { choices.push([]); counts.unprobed++; return; }
    const problems = checkProfile_(row, profiles, profile);
    if (!problems.length) {
      counts.approved++;
      choices.push(folders.concat([DELETE_CHOICE]));
      if (nameCol >= 0) nt[nameCol] = nameNote_(profile.name, metadata);
      return;
    }
    choices.push([DELETE_CHOICE]);
    counts.failed++;
    bg.fill(VALIDATION_COLORS.greyBackground);
    fc.fill(VALIDATION_COLORS.greyText);
    problems.forEach(function (p) {
      bg[p.col] = VALIDATION_COLORS.red;
      nt[p.col] = nt[p.col] ? nt[p.col] + '\n' + p.note : p.note;
    });
  });
  const range = inbox.getRange(2, 1, n, width);
  range.setBackgrounds(backgrounds).setFontColors(fontColors).setNotes(notes);
  setActionDropdowns_(inbox, choices, n + 1);
  setIntentionDropdowns_(inbox, intentionCol + 1, n, profiles.list.map(function (p) { return p.name; }));
  PropertiesService.getScriptProperties().setProperty(VALIDATION_STATE_KEY, fingerprint);
  return counts;
}

/**
 * The Intention dropdown on rows 2 .. n + 1: the profiles' names. Any other text is kept (shown
 * with a warning): validation marks it.
 */
function setIntentionDropdowns_(sheet, col, n, names) {
  const range = sheet.getRange(2, col, n, 1);
  if (!names.length) { range.clearDataValidations(); return; }
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(names, true).setAllowInvalid(true).build();
  range.setDataValidations(Array.from({ length: n }, function () { return [rule]; }));
}

/**
 * A fingerprint of everything validation depends on: Video Inbox's contents (probe results and
 * statuses), the profiles, and the Video subfolders the dropdowns offer. Not its own marks
 * (colours, notes, dropdowns), so validating does not change it.
 */
function validationFingerprint_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shown = function (sheet) {
    return sheet && sheet.getLastRow() > 0 && sheet.getLastColumn() > 0
      ? sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getDisplayValues() : [];
  };
  let folders = [];
  try {
    folders = productionFolderNames_(INBOX_LISTS.filter(function (l) { return l.probe; })[0]);
  } catch (e) { /* the same as validation then sees */ }
  const text = JSON.stringify([shown(ss.getSheetByName('Video Inbox')), shown(ss.getSheetByName(PROFILES_SHEET)), folders]);
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

/**
 * Validates Video Inbox if anything it depends on changed since it was last validated (new probe
 * results, an edited profile, a new subfolder), and does nothing otherwise. Returns whether it did.
 * For the watcher, which runs every minute: the sheet is only touched when there is something new.
 */
function validateIfChanged_() {
  const stored = PropertiesService.getScriptProperties().getProperty(VALIDATION_STATE_KEY);
  if (stored && stored === validationFingerprint_()) return false;
  validateVideoInbox_();
  return true;
}

/**
 * Each cell of a range as { value, text }: value is a number for a number cell (a duration as its
 * seconds, read from the shown h:mm:ss, since Apps Script reads duration cells as dates), else the
 * shown text; text is the shown text.
 */
function readCells_(range) {
  const values = range.getValues();
  const shown = range.getDisplayValues();
  return shown.map(function (line, r) {
    return line.map(function (text, c) {
      return { value: cellValue_(values[r][c], text), text: String(text).trim() };
    });
  });
}

function cellValue_(value, text) {
  const days = parseDuration_(text);
  if (days !== '') return Math.round(days * 86400);
  if (typeof value === 'number') return value;
  const number = parseNumber_(text);
  return number === null ? String(text).trim() : number;
}

/** "29,97" / "1 920" / "50" as a number; null when the text is not one. */
function parseNumber_(text) {
  const t = String(text).replace(/[\s  ]/g, '').replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

/**
 * The profiles of the Video Profiles sheet: { columns: [{ header, col (in Video Inbox), bound
 * ('min', 'max' or null) }], list: [{ name, rules: [[allowed values] or null per column] }],
 * unknown: [headers that name no Video Inbox column] }.
 */
function readProfiles_(sheet, inboxHeaders) {
  const lower = inboxHeaders.map(function (h) { return h.toLowerCase(); });
  const width = sheet.getLastColumn();
  const n = sheet.getLastRow() - 1;
  const headers = sheet.getRange(1, 1, 1, width).getDisplayValues()[0].map(function (h) { return String(h).trim(); });
  const columns = [];
  const unknown = [];
  headers.forEach(function (h, i) {
    if (i === 0 || !h) return; // column A: the profile's name
    const m = /^(min|max)\s+(.+)$/i.exec(h);
    const target = (m ? m[2] : h).toLowerCase();
    const col = lower.indexOf(target);
    if (col < 0) { unknown.push(h); return; }
    columns.push({ header: h, col: col, at: i, bound: m ? m[1].toLowerCase() : null });
  });
  const list = [];
  if (n > 0) {
    readCells_(sheet.getRange(2, 1, n, width)).forEach(function (row) {
      if (!row[0].text) return;
      list.push({
        name: row[0].text,
        rules: columns.map(function (c) {
          const cell = row[c.at];
          if (!cell.text) return null;
          // "8/10" -> [8, 10]; a single cell value (a number, a duration) as it is.
          const parts = cell.text.split('/').map(function (p) { return p.trim(); }).filter(Boolean);
          return parts.length > 1 ? parts.map(function (p) { return cellValue_('', p); }) : [cell.value];
        }),
      });
    });
  }
  return { columns: columns, list: list, unknown: unknown };
}

/** Whether value meets a rule (allowed values, or null for anything) of a column with bound. */
function meetsRule_(value, rule, bound) {
  if (!rule) return true;
  if (value === '' || value == null) return false;
  if (bound) {
    if (typeof value !== 'number' || typeof rule[0] !== 'number') return false;
    return bound === 'min' ? value >= rule[0] : value <= rule[0];
  }
  return rule.some(function (allowed) {
    if (typeof allowed === 'number' && typeof value === 'number') return Math.abs(allowed - value) < 1e-9;
    const text = String(allowed).toLowerCase();
    if (text.indexOf('*') >= 0) return wildcardRegExp_(text).test(String(value).toLowerCase());
    return text === String(value).toLowerCase();
  });
}

/** "prores 422*" as a pattern: * stands for any text (none included); the rest is literal. */
function wildcardRegExp_(text) {
  return new RegExp('^' + text.split('*').map(function (part) {
    return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }).join('.*') + '$');
}

/** A rule as written in a note: durations as h:mm:ss, lists with " / ". */
function ruleText_(rule, header) {
  return rule.map(function (v) {
    if (typeof v === 'number' && /duration/i.test(header)) {
      const pad = function (x) { return String(x).padStart(2, '0'); };
      return `${Math.floor(v / 3600)}:${pad(Math.floor(v / 60) % 60)}:${pad(v % 60)}`;
    }
    return String(v);
  }).join(' / ');
}

/**
 * One video (a row from readCells_) against one profile (of profiles): what it does not meet, as
 * [{ col (in Video Inbox), note }]; [] when it meets it all. Notes: "Frame rate should be 50",
 * "Max Mbit is 40".
 */
function checkProfile_(row, profiles, profile) {
  const problems = [];
  profiles.columns.forEach(function (c, i) {
    const rule = profile.rules[i];
    if (meetsRule_(row[c.col].value, rule, c.bound)) return;
    problems.push({ col: c.col, note: `${c.header} ${c.bound ? 'is' : 'should be'} ${ruleText_(rule, c.header)}` });
  });
  return problems;
}
