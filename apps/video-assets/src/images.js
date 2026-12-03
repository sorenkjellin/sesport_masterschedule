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
      return [f.id, f.name, f.modified, f.size, f.width || '', f.height || '', imageAspect_(f.width, f.height), f.relPath];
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
function driveImageFiles_(folderId, prefix, out) {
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
                   size: Number(f.size || 0), width: turned ? h : w, height: turned ? w : h });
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
