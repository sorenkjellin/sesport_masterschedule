// The suppliers and their keys. The service reads them from a file Cloud Run mounts from Secret
// Manager (SUPPLIERS_FILE), holding only each key's SHA-256, never the key:
//
//   { "suppliers": [ { "name": "Sportway", "keySha256": "…64 hex…", "maxBytes": 16106127360,
//                      "types": [".mp4", ".mov"], "enabled": true, "callbackSecret": "…" } ] }
//
// callbackSecret signs the supplier's callbacks (sweep.js); the supplier has it too. Without one,
// no callbacks are sent.
//
// node src/suppliers.js new NAME   makes a new key: writes it to a file only you can read, and prints
//                                  the entry to add to the file above (with its hash, not the key).
// node src/suppliers.js callback-secret FILE NAME   gives NAME in the suppliers file FILE a new
//                                  callback secret, and writes it to a file only you can read.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULTS = { maxBytes: 15 * 1024 ** 3, types: ['.mp4', '.mov'], enabled: true };
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

function loadSuppliers(text) {
  const j = JSON.parse(text);
  const list = (j.suppliers || []).map((s) => Object.assign({}, DEFAULTS, s));
  for (const s of list) {
    if (!s.name || !/^[A-Za-z0-9 _-]{1,40}$/.test(s.name)) throw new Error(`A supplier's name is missing or not plain: "${s.name}"`);
    if (!/^[0-9a-f]{64}$/.test(s.keySha256 || '')) throw new Error(`${s.name}: keySha256 must be 64 hex characters`);
    s.types = s.types.map((t) => t.toLowerCase());
    if (s.callbackSecret !== undefined && (typeof s.callbackSecret !== 'string' || s.callbackSecret.length < 32)) {
      throw new Error(`${s.name}: callbackSecret must be at least 32 characters`);
    }
  }
  return list;
}

/** The supplier whose key is in an Authorization header ("Bearer KEY"), or null. */
function supplierFor(list, header) {
  const m = /^Bearer\s+(\S+)$/.exec(header || '');
  if (!m) return null;
  const hash = sha256(m[1]);
  // Compare with every supplier, in constant time, so the time taken does not hint at a key.
  let found = null;
  for (const s of list) {
    if (crypto.timingSafeEqual(hash, Buffer.from(s.keySha256, 'hex')) && s.enabled) found = s;
  }
  return found;
}

const safe = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');

if (require.main === module && process.argv[2] === 'callback-secret') {
  const [, file, name] = process.argv.slice(2);
  if (!file || !name) { console.error('Usage: node src/suppliers.js callback-secret FILE NAME'); process.exit(1); }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const s = (j.suppliers || []).find((x) => x.name === name);
  if (!s) { console.error(`No supplier ${name} in ${file}`); process.exit(1); }
  const out = path.join(os.homedir(), `ingest-callback-secret-${safe(name)}.txt`);
  s.callbackSecret = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(out, s.callbackSecret + '\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  console.log(`${name} has a new callback secret in ${file}; a copy for ${name} is in ${out} (only you can read it).`);
  console.log(`Store the file in Secret Manager (gcloud secrets versions add …) and deploy, then send ${name} the secret by a safe channel.`);
} else if (require.main === module) {
  const [cmd, name] = process.argv.slice(2);
  if (cmd !== 'new' || !name) {
    console.error('Usage: node src/suppliers.js new NAME | callback-secret FILE NAME');
    process.exit(1);
  }
  const key = 'sk_' + crypto.randomBytes(32).toString('base64url');
  const file = path.join(os.homedir(), `ingest-key-${safe(name)}.txt`);
  fs.writeFileSync(file, key + '\n', { mode: 0o600, flag: 'wx' });
  console.log(`The key is in ${file} (only you can read it). Send it to ${name} by a safe channel, then delete the file.`);
  console.log('Add this to the suppliers file (it has the key\'s hash, not the key):');
  console.log(JSON.stringify({ name, keySha256: sha256(key).toString('hex'), maxBytes: DEFAULTS.maxBytes, types: DEFAULTS.types, enabled: true }));
}

module.exports = { loadSuppliers, supplierFor, sha256 };
