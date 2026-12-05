// The sweep, run every minute by Cloud Scheduler (POST /internal/sweep): for each open delivery
// (deliveries.js), it
//   - reads its verdict from Video Inbox while the clip is there (verdict.js): checked, with
//     `technical`, or failed when it could not be probed; the verdict follows the profiles while the
//     clip stays in the inbox;
//   - notes when the clip has left the inbox (what became of it is phase 4's `review`): when its row,
//     once seen, is gone. A clip not listed yet (the watcher lists new files once a minute) waits;
//   - sends the callback it has waiting, if any: the delivery as GET shows it, signed with the
//     supplier's callback secret (X-Sesport-Signature: sha256=<hex HMAC-SHA256 of the body>), retried
//     with growing gaps for 24 hours;
//   - takes it off the open list when nothing more can happen to it.
// Before that, it applies the Delivery Log's reviews (review.js): a delivery whose review changes is
// opened again, so its callback goes out in the same sweep.
'use strict';
const crypto = require('node:crypto');
const { publicView } = require('./deliveries');
const { readVerdicts } = require('./verdict');
const { applyReviews } = require('./review');

const CALLBACK_TIMEOUT_MS = 10000;
const CALLBACK_GIVE_UP_MS = 24 * 3600 * 1000;
const IN_INBOX = ['in_inbox', 'checked'];

/** The wait before callback attempt n+1: 1, 2, 4 … minutes, at most 2 hours. */
const backoffMs = (attempts) => Math.min(2 * 3600 * 1000, 60000 * 2 ** Math.max(0, attempts - 1));

const signBody = (secret, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

/**
 * deps: { api, store, suppliers, cfg: { inboxSpreadsheetId, inboxSheet }, now, log, callbackFetch }
 * Resolves counts: { reviewed, open, checked, failed, left, sent, retried, closed }.
 */
async function sweep(deps) {
  const { api, store, cfg } = deps;
  const now = deps.now || (() => new Date());
  const log = deps.log || console.log;
  const post = deps.callbackFetch || fetch;
  const counts = { reviewed: 0, open: 0, checked: 0, failed: 0, left: 0, sent: 0, retried: 0, closed: 0 };
  try {
    counts.reviewed = await applyReviews({ api, store, cfg, now, log });
  } catch (e) {
    log(`Reviews not applied: ${e.message}`);
  }
  const ids = await store.openIds();
  counts.open = ids.length;
  let verdicts = null;

  for (const id of ids) {
    try {
      let d = await store.get(id);
      if (!d) { await store.close(id).catch(() => {}); continue; }

      if (IN_INBOX.includes(d.status) && d.internal.driveFileId && !d.internal.leftInbox) {
        if (!verdicts) verdicts = await readVerdicts(api, cfg.inboxSpreadsheetId, cfg.inboxSheet);
        const v = verdicts.get(d.internal.driveFileId);
        let event = ''; // what this sweep changed: 'left', 'failed' or 'checked'
        const after = await store.update(id, (x) => {
          event = '';
          if (!IN_INBOX.includes(x.status) || x.internal.leftInbox) return false;
          if (!v) {
            if (!x.internal.seenInInbox) return false; // not listed in Video Inbox yet
            x.internal.leftInbox = now().toISOString();
            event = 'left';
            return true;
          }
          const firstSeen = !x.internal.seenInInbox;
          if (firstSeen) x.internal.seenInInbox = now().toISOString();
          if (v.failed) { x.status = 'failed'; x.error = v.failed; event = 'failed'; return true; }
          if (v.technical && JSON.stringify(v.technical) !== JSON.stringify(x.technical || null)) {
            x.status = 'checked'; x.technical = v.technical; event = 'checked'; return true;
          }
          return firstSeen;
        }, now);
        if (after && after.changed && event) {
          counts[event]++;
          log(`${id}: ${event === 'left' ? 'left the inbox' : event === 'failed' ? 'failed – ' + v.failed
            : 'checked, ' + (v.technical.accepted ? 'accepted' : 'not accepted')}`);
        }
        d = after || d;
      }

      const cb = d.internal.callback;
      if (cb && Date.parse(cb.due) <= now().getTime()) {
        if (await sendCallback(d, deps.suppliers, store, post, now, log)) counts.sent++; else counts.retried++;
        d = await store.get(id);
      }

      const done = !d.internal.callback && (!IN_INBOX.includes(d.status) || d.internal.leftInbox);
      if (done) { await store.close(id); counts.closed++; }
    } catch (e) {
      log(`${id}: sweep failed: ${e.message}`);
    }
  }
  return counts;
}

/** Sends a delivery's waiting callback. Resolves true when it was received (2xx). */
async function sendCallback(d, suppliers, store, post, now, log) {
  const supplier = suppliers.find((s) => s.name === d.internal.supplier);
  const sentFor = d.updated;
  if (!supplier || !supplier.callbackSecret) {
    log(`${d.id}: no callback secret for ${d.internal.supplier}; callbacks are not sent`);
    await store.update(d.id, (x) => { delete x.internal.callback; x.internal.callbackError = 'no callback secret'; return true; }, now);
    return false;
  }
  const body = JSON.stringify(publicView(d));
  let error = '';
  try {
    const res = await post(d.internal.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Sesport-Signature': signBody(supplier.callbackSecret, body),
        'User-Agent': 'seSPORT-ingest/1' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => {});
    if (res.status < 200 || res.status > 299) error = `answered ${res.status}`;
  } catch (e) {
    error = e.name === 'TimeoutError' ? 'no answer within 10 s' : e.message;
  }
  await store.update(d.id, (x) => {
    const c = x.internal.callback;
    if (!c) return false;
    if (!error) {
      // Changed again while this was being sent: send the new state too.
      if (x.updated !== sentFor) x.internal.callback = { due: now().toISOString(), attempts: 0, since: now().toISOString() };
      else delete x.internal.callback;
      delete x.internal.callbackError;
      return true;
    }
    c.attempts += 1;
    x.internal.callbackError = error;
    if (now().getTime() - Date.parse(c.since) > CALLBACK_GIVE_UP_MS) {
      delete x.internal.callback;
      x.internal.callbackGaveUp = now().toISOString();
    } else {
      c.due = new Date(now().getTime() + backoffMs(c.attempts)).toISOString();
    }
    return true;
  }, now);
  log(`${d.id}: callback ${error ? 'failed (' + error + ')' : 'sent'}`);
  return !error;
}

module.exports = { sweep, signBody, backoffMs };
