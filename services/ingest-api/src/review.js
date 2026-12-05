// Phase 4: a delivery's `review`, what our editors did with the clip, read from the Asset Manager's
// "Delivery Log" tab (apps/video-assets/src/deliveryLog.js), where the Action column notes each move
// or delete of a delivered clip and of the copies made from it (trimmed or converted):
//
//   the delivered file (Role "original") moved to production   accepted
//   else a copy moved to production                             replaced
//   else the delivered file deleted                             rejected
//   else (nothing yet, or only copies deleted)                  pending
//
// It is worked out from all of a delivery's rows, so it does not depend on their order, and a later
// row can change it (a copy taken in after the original was deleted: rejected → replaced). The sweep
// applies it every minute; reviews.json in the bucket remembers what was applied, so only a change
// reads and writes the delivery. The change is called back like any other (deliveries.js).
'use strict';

const LOG_SHEET = 'Delivery Log';
const APPLIED = 'reviews.json';

/** The log's rows (the header first) → Map from delivery id to { state, updated }, for those decided. */
function reviewsFromLog(rows) {
  const out = new Map();
  if (!rows || !rows.length) return out;
  const headers = rows[0].map((h) => String(h || '').trim());
  const col = (h) => headers.indexOf(h);
  const [timeCol, idCol, roleCol, outcomeCol] = [col('Time'), col('Delivery'), col('Role'), col('Outcome')];
  if (idCol < 0 || outcomeCol < 0) throw new Error(`${LOG_SHEET} has no "Delivery" or "Outcome" column`);
  const byDelivery = new Map();
  for (const r of rows.slice(1)) {
    const id = String(r[idCol] || '').trim();
    if (!/^dlv_[0-9a-f]{16}$/.test(id)) continue;
    if (!byDelivery.has(id)) byDelivery.set(id, []);
    byDelivery.get(id).push({ time: String(r[timeCol] || ''), copy: String(r[roleCol] || '').trim() === 'copy',
      outcome: String(r[outcomeCol] || '').trim() });
  }
  for (const [id, events] of byDelivery) {
    events.sort((a, b) => a.time.localeCompare(b.time));
    const first = (pick) => events.find(pick);
    const decided = [
      ['accepted', first((e) => !e.copy && e.outcome === 'accepted')],
      ['replaced', first((e) => e.copy && e.outcome === 'accepted')],
      ['rejected', first((e) => !e.copy && e.outcome === 'rejected')],
    ].find(([, e]) => e);
    if (decided) out.set(id, { state: decided[0], updated: decided[1].time });
  }
  return out;
}

/**
 * Applies the log's reviews to the deliveries whose review changed since last time. deps: { api,
 * store, cfg: { bucket, inboxSpreadsheetId, logSheet }, now, log }. Resolves how many changed.
 * A log that cannot be read (no such tab yet) changes nothing.
 */
async function applyReviews(deps) {
  const { api, store, cfg } = deps;
  const log = deps.log || console.log;
  let rows;
  try {
    rows = await api.sheets.values(cfg.inboxSpreadsheetId, `'${cfg.logSheet || LOG_SHEET}'!A:H`);
  } catch (e) {
    if (!/Unable to parse range/i.test(e.message)) log(`The ${LOG_SHEET} was not read: ${e.message}`);
    return 0;
  }
  const reviews = reviewsFromLog(rows);
  const stored = await api.storage.readJson(cfg.bucket, APPLIED);
  const applied = (stored && stored.value) || {};
  let changed = 0;
  let dirty = !stored;
  for (const [id, review] of reviews) {
    if (applied[id] === review.state) continue;
    const d = await store.update(id, (x) => {
      if (x.review && x.review.state === review.state) return false;
      x.review = { state: review.state, updated: review.updated };
      return true;
    }, deps.now);
    if (d && d.changed) { changed++; log(`${id}: review ${review.state}`); }
    applied[id] = review.state;
    dirty = true;
  }
  if (dirty) await api.storage.writeJson(cfg.bucket, APPLIED, applied);
  return changed;
}

module.exports = { reviewsFromLog, applyReviews, LOG_SHEET };
