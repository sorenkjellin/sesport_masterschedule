// Checks a new delivery as docs/ingest-api/openapi.yaml describes it, and matches sport and league
// to the master schedule's lists.
'use strict';
const path = require('node:path');

const PLATFORMS = ['linear', 'streaming', 'social'];
// Drive allows 124 bytes per property, key and value together (properties.js stores these).
const PROPERTY_BYTES = 124;
const bytes = (s) => Buffer.byteLength(String(s));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) &&
  new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

/**
 * Checks body (a parsed POST /v1/deliveries) for supplier ({ maxBytes, types }). Returns
 * { status: 400 | 413 | 415, errors } when it is refused, else { delivery }: the fields kept, cleaned.
 */
function checkNewDelivery(body, supplier) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, errors: ['the body must be a JSON object'] };
  const text = (v, name, { required, maxBytes, maxChars } = {}) => {
    if (v === undefined || v === null || v === '') {
      if (required) errors.push(`${name} is required`);
      return undefined;
    }
    if (typeof v !== 'string') { errors.push(`${name} must be a string`); return undefined; }
    const t = v.trim();
    if (!t && required) { errors.push(`${name} is required`); return undefined; }
    if (maxBytes && bytes(t) > maxBytes) errors.push(`${name} is too long (at most ${maxBytes} bytes; å, ä, ö and other letters outside A–Z take two)`);
    if (maxChars && t.length > maxChars) errors.push(`${name} is too long (at most ${maxChars} characters)`);
    return t || undefined;
  };

  const externalId = text(body.externalId, 'externalId', { required: true, maxBytes: 100 });
  const filename = text(body.filename, 'filename', { required: true, maxChars: 200 });
  if (filename && /[\/\\\u0000-\u001f]/.test(filename)) errors.push('filename must be a plain file name (no folders)');
  if (!Number.isSafeInteger(body.size) || body.size < 1) errors.push('size must be a whole number of bytes, at least 1');
  let md5;
  if (body.md5 !== undefined && body.md5 !== null && body.md5 !== '') {
    if (typeof body.md5 !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(body.md5)) errors.push('md5 must be the base64 MD5 of the file (24 characters, ending in ==)');
    else md5 = body.md5;
  }
  let callbackUrl;
  if (body.callbackUrl !== undefined && body.callbackUrl !== null && body.callbackUrl !== '') {
    try {
      const u = new URL(body.callbackUrl);
      if (u.protocol !== 'https:') throw new Error();
      if (body.callbackUrl.length > 500) errors.push('callbackUrl is too long');
      callbackUrl = body.callbackUrl;
    } catch (e) {
      errors.push('callbackUrl must be an https address');
    }
  }

  const m = body.metadata;
  let metadata;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    errors.push('metadata is required');
  } else {
    metadata = {
      title: text(m.title, 'metadata.title', { required: true, maxBytes: 100 }),
      sport: text(m.sport, 'metadata.sport', { required: true, maxBytes: 100 }),
      league: text(m.league, 'metadata.league', { maxBytes: 100 }),
      intention: text(m.intention, 'metadata.intention', { maxBytes: 100 }),
      editor: text(m.editor, 'metadata.editor', { maxBytes: 100 }),
      description: text(m.description, 'metadata.description', { maxChars: 2000 }),
    };
    const r = m.rights;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      errors.push('metadata.rights is required ({} means all rights)');
    } else {
      const rights = {};
      if (r.territories !== undefined && r.territories !== null) {
        if (!Array.isArray(r.territories) || r.territories.some((t) => typeof t !== 'string' || !/^[A-Z]{2}$/.test(t))) {
          errors.push('metadata.rights.territories must be a list of two-letter country codes (ISO 3166, e.g. "SE")');
        } else if (r.territories.length) {
          rights.territories = [...new Set(r.territories)];
          if (bytes('sesport.territories') + bytes(rights.territories.join(',')) > PROPERTY_BYTES) {
            errors.push('metadata.rights.territories has too many countries (at most 35)');
          }
        }
      }
      if (r.platforms !== undefined && r.platforms !== null) {
        if (!Array.isArray(r.platforms) || r.platforms.some((p) => !PLATFORMS.includes(p))) {
          errors.push(`metadata.rights.platforms must be a list of ${PLATFORMS.join(', ')}`);
        } else if (r.platforms.length) {
          rights.platforms = [...new Set(r.platforms)];
        }
      }
      for (const d of ['from', 'to']) {
        if (r[d] === undefined || r[d] === null || r[d] === '') continue;
        if (typeof r[d] !== 'string' || !isDate(r[d])) errors.push(`metadata.rights.${d} must be a date, YYYY-MM-DD`);
        else rights[d] = r[d];
      }
      if (rights.from && rights.to && rights.to < rights.from) errors.push('metadata.rights.to is before metadata.rights.from');
      metadata.rights = rights;
    }
    for (const k of Object.keys(metadata)) if (metadata[k] === undefined) delete metadata[k];
  }
  if (errors.length) return { status: 400, errors };

  if (body.size > supplier.maxBytes) {
    return { status: 413, errors: [`the file is larger than your limit (${Math.floor(supplier.maxBytes / 1024 ** 3)} GB)`] };
  }
  const ext = path.extname(filename).toLowerCase();
  if (!supplier.types.includes(ext)) {
    return { status: 415, errors: [`${ext || 'a file without an extension'} is not a file type you may send (${supplier.types.join(', ')})`] };
  }
  return { delivery: { externalId, filename, size: body.size, md5, callbackUrl, metadata } };
}

/**
 * Matches metadata.sport and metadata.league to sports ([{ name, leagues }]), ignoring case: a match
 * is spelled as listed. Returns the notes about what did not match. Changes metadata.
 */
function matchSport(metadata, sports) {
  const notes = [];
  if (!sports || !sports.length) return notes;
  const sport = sports.find((s) => s.name.toLowerCase() === metadata.sport.toLowerCase());
  if (!sport) {
    notes.push(`Sport "${metadata.sport}" is not in our list`);
    return notes;
  }
  metadata.sport = sport.name;
  if (metadata.league) {
    const league = sport.leagues.find((l) => l.toLowerCase() === metadata.league.toLowerCase());
    if (league) metadata.league = league;
    else notes.push(`League "${metadata.league}" is not in our list for ${sport.name}`);
  }
  return notes;
}

/**
 * Matches metadata.intention to intentions (the Video Profiles' names), ignoring case: a match is
 * spelled as listed. Returns the notes about one that did not match. Changes metadata.
 */
function matchIntention(metadata, intentions) {
  if (!metadata.intention || !intentions || !intentions.length) return [];
  const found = intentions.find((i) => i.toLowerCase() === metadata.intention.toLowerCase());
  if (found) { metadata.intention = found; return []; }
  return [`Intention "${metadata.intention}" is not one of ours (GET /v1/intentions): the clip cannot be accepted until we set one`];
}

/** Video Profiles' column A (rows of [name]) as the list of intentions, without empty or repeated ones. */
function intentionsFromRows(rows) {
  const out = [];
  for (const [name] of rows) {
    const n = String(name || '').trim();
    if (n && !out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

/** The master schedule's Program tab (rows of [sport, league]) as [{ name, leagues }]. */
function sportsFromRows(rows) {
  const byName = new Map();
  for (const [sport, league] of rows) {
    const s = String(sport || '').trim();
    if (!s) continue;
    if (!byName.has(s.toLowerCase())) byName.set(s.toLowerCase(), { name: s, leagues: [] });
    const entry = byName.get(s.toLowerCase());
    const l = String(league || '').trim();
    if (l && !entry.leagues.some((x) => x.toLowerCase() === l.toLowerCase())) entry.leagues.push(l);
  }
  return [...byName.values()];
}

module.exports = { checkNewDelivery, matchSport, sportsFromRows, matchIntention, intentionsFromRows, PLATFORMS, PROPERTY_BYTES };
