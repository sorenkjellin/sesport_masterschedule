// The Asset Manager's web endpoint (deployed once as a web app: docs/media-probe.md, "Validating as
// soon as the probe is done"). It does one thing: the probe job (services/media-probe) asks it to
// validate Video Inbox as soon as it has written its results, so the Action dropdowns appear within
// seconds instead of at the asset watcher's next run.
//
//   POST <web app URL>   {"secret": "…", "action": "validate"}
//   → {"ok": true, "validated": true|false}   validated: whether anything had changed (validateIfChanged_)
//   → {"ok": true, "busy": true}              a move or the watcher held the lock for 50 s: the watcher catches up
//   → {"ok": false, "error": "…"}             a wrong secret, or no secret set here
//
// It runs as whoever deployed it, and anyone may call it: the probe job has no Google account the
// Asset Manager would know. The secret (Script Property VALIDATE_SECRET, the same as the job's) keeps
// strangers out; even so, all a call can do is start a validation.

const VALIDATE_SECRET_KEY = 'VALIDATE_SECRET';

function doPost(e) {
  const out = handleWebRequest_(e && e.postData ? e.postData.contents : '');
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** The answer to a request body (JSON text), as doPost sends it. */
function handleWebRequest_(body) {
  const secret = optionalProperty_(VALIDATE_SECRET_KEY, '');
  let request;
  try {
    request = JSON.parse(body || '{}');
  } catch (e) {
    return { ok: false, error: 'the body is not JSON' };
  }
  if (!secret || !sameSecret_(String(request.secret || ''), secret)) return { ok: false, error: 'not allowed' };
  if (request.action !== 'validate') return { ok: false, error: 'unknown action' };
  const lock = LockService.getScriptLock();
  // The watcher's run that started the probe often still holds it (mail, proxies): wait for it.
  if (!lock.tryLock(50000)) return { ok: true, busy: true };
  try {
    return { ok: true, validated: validateIfChanged_() };
  } finally {
    lock.releaseLock();
  }
}

/** Whether two secrets are the same, compared as SHA-256 digests (the time taken does not depend on where they differ). */
function sameSecret_(a, b) {
  const digest = function (s) { return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8); };
  const x = digest(a);
  const y = digest(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
