// The "Delivery Log" tab: what the Action column did with each clip delivered through the ingest API
// (docs/ingest-api.md). The ingest API reads it every minute and tells the supplier its delivery's
// `review` (services/ingest-api/src/review.js):
//   the delivered file moved to production            accepted
//   a trimmed or converted copy of it moved instead   replaced
//   the delivered file deleted (and no copy moved)    rejected
// A row per move or delete, never changed afterwards, so the log is also a record of who did what.
// A copy carries the delivery's id and sesport.copyOf (the delivered file it was made from: the
// video-proxy job), so Role says whether the row is about the original or a copy.

const DELIVERY_LOG_SHEET = 'Delivery Log';
const DELIVERY_LOG_HEADERS = ['Time', 'Delivery', 'Drive file ID', 'Name', 'Role', 'Outcome', 'Folder', 'By'];

/**
 * Notes in the Delivery Log what was done with a file: outcome 'accepted' (moved to folder) or
 * 'rejected' (deleted). properties: the file's Drive properties, read before it was moved or
 * deleted. Does nothing for a file that was not delivered. A failure is logged, never thrown: the
 * move has happened, and the supplier's review then stays pending.
 */
function logDeliveryOutcome_(fileId, name, properties, outcome, folder, by) {
  const p = properties || {};
  if (!p['sesport.delivery']) return false;
  try {
    const sheet = getOrCreateSheet_(DELIVERY_LOG_SHEET, DELIVERY_LOG_HEADERS);
    const row = [new Date().toISOString(), p['sesport.delivery'], fileId, name,
      p['sesport.copyOf'] && p['sesport.copyOf'] !== fileId ? 'copy' : 'original', outcome, folder || '', by || ''];
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length).setNumberFormat('@').setValues([row]);
    return true;
  } catch (e) {
    console.log(`The Delivery Log was not written for ${name} (${p['sesport.delivery']}, ${outcome}): ${e.message}`);
    return false;
  }
}

/** A file's Drive properties ({} when they cannot be read): what logDeliveryOutcome_ needs. */
function filePropertiesOrNone_(fileId) {
  try {
    return Drive.Files.get(fileId, { supportsAllDrives: true, fields: 'properties' }).properties || {};
  } catch (e) {
    console.log(`The properties of ${fileId} were not read: ${e.message}`);
    return {};
  }
}
