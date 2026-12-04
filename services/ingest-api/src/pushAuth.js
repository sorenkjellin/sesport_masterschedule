// Checks the token Pub/Sub sends with each push (an OpenID Connect token Google signs for the push
// subscription's service account), so only our subscription can tell the service an upload finished.
'use strict';
const crypto = require('node:crypto');

const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/** A verify(authorizationHeader) function resolving true or false. options: { audience, email, fetch, certsUrl, now } */
function pushVerifier({ audience, email, fetch: fetchFn = fetch, certsUrl = CERTS, now = () => Date.now() }) {
  let keys = null;
  let fetched = 0;
  async function key(kid) {
    if (!keys || !keys[kid] || now() - fetched > 3600 * 1000) {
      const res = await fetchFn(certsUrl);
      if (!res.ok) throw new Error(`Google's certificates could not be read (${res.status})`);
      keys = {};
      for (const k of (await res.json()).keys || []) keys[k.kid] = crypto.createPublicKey({ key: k, format: 'jwk' });
      fetched = now();
    }
    return keys[kid] || null;
  }
  const part = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());

  return async function verify(header) {
    const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(header || '');
    if (!m) return false;
    try {
      const head = part(m[1]);
      const claims = part(m[2]);
      if (head.alg !== 'RS256') return false;
      const k = await key(head.kid);
      if (!k) return false;
      const ok = crypto.verify('RSA-SHA256', Buffer.from(m[1] + '.' + m[2]), k, Buffer.from(m[3], 'base64url'));
      const t = now() / 1000;
      return ok && ISSUERS.includes(claims.iss) && claims.aud === audience && claims.email === email &&
        claims.email_verified === true && claims.exp > t && (!claims.iat || claims.iat < t + 300);
    } catch (e) {
      return false;
    }
  };
}

module.exports = { pushVerifier };
