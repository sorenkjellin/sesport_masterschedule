// The "coming up" feed: reads Kalender, picks each show's image and publishes the upcoming shows
// to Cachearoo for the graphic.

const BUCKET = 'sesport';
const KEY = 'comingup';
// the Gfx&Web tab is published as it is, one object per row, under both keys: for the graphics
// and for the website (whose server reads it; the public page never reaches Cachearoo)
const GFX_KEY = 'comingup-gfx';
const WEB_KEY = 'comingup-web';
const GFX_SHEET = 'Gfx&Web';
// the tab's name before it was renamed, still read while no tab has the new one
const GFX_SHEET_OLD = 'Gfx';

// at most this many upcoming shows are published, soonest first
const MAX_SHOWS = 10;
// a show's image is its episode image, else its series image, else its genre's: Genre/<genre>.png
// in the Drive folder, uploaded under ELMO_FOLDER ("images/Genre/Handboll.png" for the genre Handboll)
const GENRE_FOLDER = 'Genre';
const GENRE_EXT = '.png';

// Writes the schedule, and the Gfx&Web tab for the graphics and for the website, to Cachearoo.
function publishComingUp() {
  const base = requiredProperty_('ELMO_CACHEAROO_URL');
  const apiKey = requiredProperty_('ELMO_KEY');
  const project = requiredProperty_('ELMO_PROJECT');
  const value = buildComingUp(readSchedule(), uploadedImages(), project, new Date());
  const gfx = readGfx();
  cachearooWrite_(base, apiKey, BUCKET, KEY, value);
  cachearooWrite_(base, apiKey, BUCKET, GFX_KEY, gfx);
  cachearooWrite_(base, apiKey, BUCKET, WEB_KEY, gfx);
  toast_(`${value.shows.length} shows published to coming up loop, graphics and web`, 'Elmo');
}

// The Gfx&Web tab as an array with one object per row: each column's header is the name and the cell
// the value. Numbers and checkboxes stay numbers and booleans; everything else, dates too, is the
// text as displayed. Columns without a header and empty rows are left out.
function readGfx() {
  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName(GFX_SHEET) || ss.getSheetByName(GFX_SHEET_OLD);
  if (!sheet) throw new Error(`There is no sheet named "${GFX_SHEET}"`);
  const range = sheet.getDataRange();
  const [, ...values] = range.getValues();
  const [headers = [], ...shown] = range.getDisplayValues();
  const names = headers.map((h) => String(h).trim());
  const cell = (r, i) => {
    const v = values[r] && values[r][i];
    return typeof v === 'number' || typeof v === 'boolean' ? v : shown[r][i];
  };
  const result = [];
  shown.forEach((row, r) => {
    if (!row.some((text, i) => names[i] && String(text).trim() !== '')) return;
    const entry = {};
    names.forEach((name, i) => { if (name) entry[name] = cell(r, i); });
    result.push(entry);
  });
  return result;
}

// The JSON that would be written, without writing it.
function showComingUpJson() {
  const project = optionalProperty_('ELMO_PROJECT', '');
  showTextDialog_('Coming up',
    JSON.stringify(buildComingUp(readSchedule(), uploadedImages(), project, new Date()), null, 2));
}

// The schedule columns the graphic uses. A header matches ignoring case and surrounding spaces;
// the first of a column's names that the sheet has is used.
const COLUMNS = {
  date: ['Datum'],
  start: ['Börjar'],
  end: ['Slutar'],
  genre: ['Genre'],
  league: ['Ligans namn'],
  series: ['Programtitel', 'Progamtitel'],
  episode: ['Avsnitt'],
  live: ['Live/Rerun'],
  description: ['Avsnittsbeskrivning'],
  seriesImage: ['Programbild'],
  episodeImage: ['Avsnittsbild'],
};

// The schedule sheet: its rows (as displayed), its lowercased headers and each column's index
// (-1 when the sheet does not have it).
function readSchedule() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(SCHEDULE_SHEET);
  if (!sheet) throw new Error(`There is no sheet named "${SCHEDULE_SHEET}"`);
  const [headers, ...rows] = sheet.getDataRange().getDisplayValues();
  const names = headers.map((h) => String(h).trim().toLowerCase());
  const cols = findColumns_(headers, COLUMNS);
  ['date', 'start'].forEach((key) => {
    if (cols[key] < 0) throw new Error(`The sheet "${SCHEDULE_SHEET}" has no column "${COLUMNS[key][0]}"`);
  });
  return { sheet, names, rows, cols };
}

function field(schedule, row, key) {
  const i = schedule.cols[key];
  return i >= 0 ? String(row[i] ?? '').trim() : '';
}

// The shows not yet started, soonest first, at most MAX_SHOWS.
function buildComingUp(schedule, uploaded, project, now) {
  const shows = [];
  for (const row of schedule.rows) {
    const date = field(schedule, row, 'date');
    const startTime = field(schedule, row, 'start');
    const start = parseLocal(date, startTime);
    if (!start || start <= now) continue;
    const endTime = field(schedule, row, 'end');
    let end = endTime ? parseLocal(date, endTime) : null;
    // a show that ends after midnight
    if (end && end <= start) end = new Date(end.getTime() + 24 * 3600 * 1000);

    const title = field(schedule, row, 'episode') || field(schedule, row, 'series');
    shows.push({
      id: `${date} ${startTime} ${title}`,
      start: start.toISOString(),
      end: end ? end.toISOString() : null,
      sport: field(schedule, row, 'genre'),
      league: field(schedule, row, 'league'),
      title,
      description: field(schedule, row, 'description'),
      image: elmoFileUrl_(pickImage(schedule, row, uploaded), project),
      live: field(schedule, row, 'live').toLowerCase() === 'live',
    });
  }
  shows.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return { shows: shows.slice(0, MAX_SHOWS) };
}

// "2026-11-07" or "7.11.2026", and "17.50" or "17:50", in Stockholm time
function parseLocal(date, time) {
  return parseLocalDateTime_(date, time, TIME_ZONE);
}

// The images uploaded to Elmo, by the image sheet: byPath[elmo path] is true; byName[file name]
// (lowercased, with and without its extension) is its Elmo path, or null when uploaded images in
// different folders share the name.
function uploadedImages() {
  const byPath = {};
  const byName = {};
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEET_NAME);
  if (sheet) {
    readTextRows_(sheet, HEADERS.length).forEach(function (r) {
      // A changed image's previous version is still in Elmo.
      if (!/^(Uploaded|Up to date)/.test(r[COL.status]) && r[COL.status] !== CHANGED) return;
      const path = r[COL.path];
      byPath[path] = true;
      [r[COL.name], path.split('/').pop()].forEach(function (name) {
        const full = String(name).trim().toLowerCase();
        [full, full.replace(/\.[^.]+$/, '')].forEach(function (key) {
          if (key) byName[key] = key in byName && byName[key] !== path ? null : path;
        });
      });
    });
  }
  return { byPath, byName };
}

// An image cell as a URL or an uploaded image's Elmo path; '' when it is neither.
function resolveImage(value, uploaded) {
  if (/^https?:\/\//i.test(value)) return value;
  const path = value.replace(/^\/+/, '');
  if (uploaded.byPath[path]) return path;
  return path.indexOf('/') < 0 ? uploaded.byName[path.toLowerCase()] || '' : '';
}

// A row's image (an Elmo path or a URL, '' for none): its episode image, else its series image,
// else its genre's, the first that is in Elmo.
function pickImage(schedule, row, uploaded) {
  for (const key of ['episodeImage', 'seriesImage']) {
    const value = field(schedule, row, key);
    const found = value && resolveImage(value, uploaded);
    if (found) return found;
  }
  const genre = genreImage(field(schedule, row, 'genre'));
  return genre && uploaded.byPath[genre] ? genre : '';
}

// The genre's image path in the project, as the upload names it ("/" in a name becomes "-")
function genreImage(genre) {
  if (!genre) return '';
  const folder = trimSlashes_(optionalProperty_('ELMO_FOLDER', 'images'));
  return `${folder}/${GENRE_FOLDER}/${genre.replace(/\//g, '-')}${GENRE_EXT}`;
}
