// The deliveries, kept as JSON objects in the bucket:
//   deliveries/<id>.json                       the delivery: what the API shows, plus `internal`
//   external/<supplier>/<sha256 of externalId>.json   { id }: finds a delivery by the supplier's own id
//   uploads/<id>/<filename>                    the file while it is being uploaded and copied
//   open/<id>                                  a delivery the sweep looks at (server.js): in the inbox
//                                              waiting for or able to change its verdict, or with a
//                                              callback waiting
//
// Every change is a read, then a write that only succeeds if nobody wrote in between (Cloud Storage's
// generation precondition), retried on a clash. So the service's instances and the copy job never
// overwrite each other's changes, and only one of them moves a delivery on from a given status.
'use strict';
const crypto = require('node:crypto');

const ATTEMPTS = 5;
// What a supplier sees change, and is called back about.
const signature = (d) => JSON.stringify([d.status, d.technical || null, d.review || null, d.error || null]);
const OPEN_STATUSES = ['in_inbox', 'checked'];

function deliveryStore(storage, bucket) {
  const object = (id) => `deliveries/${id}.json`;
  const externalObject = (supplier, externalId) =>
    `external/${supplier.toLowerCase()}/${crypto.createHash('sha256').update(externalId).digest('hex')}.json`;

  async function get(id) {
    if (!/^dlv_[0-9a-f]{16}$/.test(id)) return null;
    const r = await storage.readJson(bucket, object(id));
    return r ? r.value : null;
  }

  /**
   * Changes a delivery: change(delivery) changes it in place and returns true, or returns false to
   * leave it as it is. Resolves the delivery as it is afterwards, with `changed`; null when there is none.
   */
  async function update(id, change, now = () => new Date()) {
    for (let attempt = 1; ; attempt++) {
      const r = await storage.readJson(bucket, object(id));
      if (!r) return null;
      const d = r.value;
      const before = signature(d);
      if (!change(d)) return Object.assign(d, { changed: false });
      const t = now().toISOString();
      d.updated = t;
      // A change the supplier can see is called back about (the latest state, when it is sent).
      if (signature(d) !== before && d.internal.callbackUrl && !d.internal.callback) {
        d.internal.callback = { due: t, attempts: 0, since: t };
      }
      // In the inbox (not left yet), or with a callback waiting: the sweep looks at it.
      const opening = !d.internal.open && ((OPEN_STATUSES.includes(d.status) && !d.internal.leftInbox) || !!d.internal.callback);
      if (opening) d.internal.open = true;
      try {
        await storage.writeJson(bucket, object(id), d, r.generation);
        if (opening) await storage.writeJson(bucket, `open/${id}`, {});
        return Object.assign(d, { changed: true });
      } catch (e) {
        if (e.status !== 412 || attempt >= ATTEMPTS) throw e;
      }
    }
  }

  /**
   * Saves a new delivery, unless the supplier already has one with its externalId. Resolves
   * { created: true, delivery } or { created: false, delivery: the existing one }.
   */
  async function create(d) {
    const index = externalObject(d.internal.supplier, d.externalId);
    try {
      await storage.writeJson(bucket, index, { id: d.id }, '0');
    } catch (e) {
      if (e.status !== 412) throw e;
      const existing = await findByExternalId(d.internal.supplier, d.externalId);
      if (existing) return { created: false, delivery: existing };
      // The index is there but its delivery is not (its write failed): take the index over.
      await storage.writeJson(bucket, index, { id: d.id });
    }
    await storage.writeJson(bucket, object(d.id), d, '0');
    return { created: true, delivery: d };
  }

  async function findByExternalId(supplier, externalId) {
    const r = await storage.readJson(bucket, externalObject(supplier, externalId));
    return r ? get(r.value.id) : null;
  }

  /** The ids of the open deliveries. */
  async function openIds() {
    return (await storage.list(bucket, 'open/')).map((n) => n.slice(5)).filter((id) => /^dlv_[0-9a-f]{16}$/.test(id));
  }

  /** Takes a delivery off the open list. */
  async function close(id) {
    const d = await update(id, (x) => { if (!x.internal.open) return false; x.internal.open = false; return true; });
    await storage.remove(bucket, `open/${id}`);
    return d;
  }

  return { get, update, create, findByExternalId, openIds, close };
}

const newId = () => 'dlv_' + crypto.randomBytes(8).toString('hex');

/** What the API shows of a delivery: everything but `internal`, and the upload address only while it is used. */
function publicView(d) {
  const out = {};
  for (const k of ['id', 'externalId', 'status', 'created', 'updated', 'received', 'uploadUrl', 'uploadExpires',
    'metadata', 'notes', 'technical', 'review', 'error']) {
    if (d[k] !== undefined) out[k] = d[k];
  }
  if (out.status !== 'awaiting_upload') { delete out.uploadUrl; delete out.uploadExpires; }
  return out;
}

module.exports = { deliveryStore, publicView, newId };
