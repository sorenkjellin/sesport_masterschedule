// The technical verdict on delivered clips, read from the Asset Manager's Video Inbox: the same
// verdict people see there (apps/video-assets/src/validation.js and mediaProbe.js), so a supplier
// gets exactly that answer.
//
// A clip is checked against the profile of its intention (column Intention) only:
//   Probe status "Probed …", the name's note starting "Approved for: <intention>"   accepted
//   Probe status "Probed …" and notes on failing cells ("Frame rate should be 50",
//     "Missing valid intention" on Intention)                                        not accepted
//   Probe status "Probed …" and no notes yet: validation has not run yet           wait
//   Probe status "Error: …" or "Not a video"                                        failed
//   empty, "Queued …", "Probing …"                                                  wait
'use strict';
const path = require('node:path');

const SHEET = 'Video Inbox';
// Video Inbox's probe columns, and what they are called in `probe`.
const PROBE_COLUMNS = {
  Duration: 'duration', 'Frame rate': 'frameRate', Width: 'width', Height: 'height', Codec: 'codec',
  Mbit: 'mbit', Scan: 'scan', 'Bit depth': 'bitDepth', Alpha: 'alpha', Audio: 'audio',
};
const NUMBERS = new Set(['frameRate', 'width', 'height', 'mbit', 'bitDepth']);

/** A cell's text as shown: numbers with a decimal comma become numbers. */
function value(key, text) {
  if (!NUMBERS.has(key)) return text;
  const n = Number(String(text).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : text;
}

/**
 * Video Inbox as rows of cells ({ formattedValue, note }) → a Map from Drive file ID to what the
 * delivery should say: { wait: true }, { failed: message }, or { technical }.
 */
function verdictsFromGrid(rows) {
  const out = new Map();
  if (!rows.length) return out;
  const text = (c) => (c && c.formattedValue !== undefined ? String(c.formattedValue).trim() : '');
  const headers = (rows[0].values || []).map(text);
  const col = (h) => headers.indexOf(h);
  const [idCol, nameCol, statusCol, intentionCol] = [col('Drive file ID'), col('Name'), col('Probe status'), col('Intention')];
  if (idCol < 0 || statusCol < 0) throw new Error(`${SHEET} has no "Drive file ID" or "Probe status" column`);
  for (const row of rows.slice(1)) {
    const cells = row.values || [];
    const id = text(cells[idCol]);
    if (!id) continue;
    const status = text(cells[statusCol]);
    if (/^Error/.test(status)) { out.set(id, { failed: `We could not analyse the file (${status.replace(/^Error:\s*/, '')}).` }); continue; }
    if (/^Not a video/.test(status)) { out.set(id, { failed: 'The file is not a video we can read.' }); continue; }
    if (!/^Probed/.test(status)) { out.set(id, { wait: true }); continue; }

    const probe = {};
    for (const [h, key] of Object.entries(PROBE_COLUMNS)) {
      const c = col(h);
      if (c >= 0 && text(cells[c]) !== '') probe[key] = value(key, text(cells[c]));
    }
    const name = text(cells[nameCol]);
    if (name) probe.container = path.extname(name).slice(1).toLowerCase();
    const intention = intentionCol >= 0 ? text(cells[intentionCol]) : '';
    // The name's note: "Approved for: <intention>" on its first line when approved, then the
    // delivery's metadata (not reasons).
    const nameNote = nameCol >= 0 && cells[nameCol] ? String(cells[nameCol].note || '') : '';
    const approved = /^Approved for:(.*)/.exec(nameNote.split('\n')[0]);
    if (approved) {
      out.set(id, { technical: { accepted: true, intention: approved[1].trim() || intention, reasons: [], probe } });
      continue;
    }
    const reasons = [];
    cells.forEach((c, i) => {
      if (i === nameCol || !c || !c.note) return;
      for (const line of String(c.note).split('\n')) if (line.trim() && !reasons.includes(line.trim())) reasons.push(line.trim());
    });
    out.set(id, reasons.length ? { technical: { accepted: false, intention, reasons, probe } } : { wait: true });
  }
  return out;
}

/** Reads Video Inbox from the Asset Manager spreadsheet: a Map as verdictsFromGrid gives. */
async function readVerdicts(api, spreadsheetId, sheet = SHEET) {
  return verdictsFromGrid(await api.sheets.grid(spreadsheetId, sheet));
}

module.exports = { verdictsFromGrid, readVerdicts, SHEET };
