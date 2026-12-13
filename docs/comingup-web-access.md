# Reading the seSport schedule from Cachearoo

## Overview

The website's server should read the seSport schedule from one Cachearoo key, `sesport/comingup-web`, with a read-only key of its own, and build the public page from it. Browsers must never talk to Cachearoo: neither the key nor the Cachearoo address must ever reach a visitor.

- **Who writes it:** the master schedule's Apps Script writes the key.
- **How often it changes:** only when someone publishes from the schedule. This web key updates with the same trigger as the coming-up loop and the data for TV graphics. Nothing changes it on a timer.
- **How to refresh:** the web server refreshes from its own timer, with the push API available as an additional option.
- **What the web server should do:** read the key on a schedule, keep the last good copy, and render the page from that copy.

## Getting the key and the address

| What | Value |
| --- | --- |
| Cachearoo base URL | `https://cachearoo.sesport.sesame-streams.com` |
| Bucket | `sesport` |
| Key | `comingup-web` |
| Credential | the playout key, sent as the `x-api-key` header |

## Keeping the key on the server

The key lives only in the web server's runtime configuration, and only server-side code reads it.

- **Store it as a secret:** an environment variable such as `CACHEAROO_KEY`, filled from the host's secret store (for example the hosting platform's secrets or a vault). Store the base URL beside it as `CACHEAROO_URL`.
- **Keep it out of the repository:** no key in code, config files that are committed, `.env` files that are committed, or build output. Add `.env` to `.gitignore`.
- **Keep it out of the browser:** never in HTML, client-side JavaScript or bundles. Frameworks that copy variables with a public prefix (`NEXT_PUBLIC_`, `VITE_` and the like) into the browser must not get it.
- **Keep it out of logs:** don't log request headers or full error objects that include them.
- **Limit who can see it:** only the people who deploy the web server need access to the secret.

## Reading the data

One HTTPS request returns the whole schedule:

```
GET https://cachearoo.sesport.sesame-streams.com/_data/sesport/comingup-web
x-api-key: <CACHEAROO_KEY>
```

The response body is the stored JSON as it is, an array of shows (see Data format), with no wrapper around it.

To check the key from a terminal (it prints the first show):

```
curl -s -H "x-api-key: $CACHEAROO_KEY" \
  https://cachearoo.sesport.sesame-streams.com/_data/sesport/comingup-web | head -c 600
```

| Status | Meaning | What the server does |
| --- | --- | --- |
| 200 | The schedule | Replace the cached copy |
| 401 or 403 | Missing, wrong or revoked key | Keep the cached copy; alert the team |
| 404 | Nothing published yet | Keep the cached copy; show an empty schedule if there is none |
| Other, or no answer | Cachearoo unavailable | Keep the cached copy; retry next round |

**Fetch on a schedule, not per visitor.** Read the key every 1 to 5 minutes and serve every page from the cached copy. Visitor traffic must not reach Cachearoo, and the page will keep showing the last good schedule while Cachearoo is unavailable.

For direct updates see Push API below.

**Escape everything on output.** Titles and other texts should be rendered as text, never as HTML.

Example in Node.js 18 or later (no libraries):

```javascript
const URL_ = `${process.env.CACHEAROO_URL}/_data/sesport/comingup-web`;
let schedule = [];          // the last good copy
let fetchedAt = null;

async function refresh() {
  try {
    const res = await fetch(URL_, {
      headers: { 'x-api-key': process.env.CACHEAROO_KEY },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200) {
      const value = await res.json();
      if (Array.isArray(value)) { schedule = value; fetchedAt = new Date(); }
    } else if (res.status === 401 || res.status === 403) {
      console.error('comingup-web: the key was refused (status %d)', res.status);
    } else if (res.status !== 404) {
      console.warn('comingup-web: status %d, keeping the last copy', res.status);
    }
  } catch (err) {
    console.warn('comingup-web: %s, keeping the last copy', err.message);
  }
}

refresh();
setInterval(refresh, 60_000);
// Page handlers read `schedule` and escape every value they print.
```

## Push API (optional)

Polling every minute is enough for a schedule page. If the server should update the moment someone publishes, it can subscribe to the key over a WebSocket instead, with the same playout key:

```
wss://ws.cachearoo.sesport.sesame-streams.com/?apiKey=<CACHEAROO_KEY>
```

Stinky's client library `@stinkycomputing/cachearoo` handles that connection and reconnects on its own:

```javascript
import { Cachearoo } from '@stinkycomputing/cachearoo';

const cachearoo = new Cachearoo({
  host: 'cachearoo.sesport.sesame-streams.com',  // CACHEAROO_URL without https://
  port: 443, secure: true, wsSubDomain: 'ws',
  apiKey: process.env.CACHEAROO_KEY,
});
cachearoo.connection.addListener('sesport', 'comingup-web', true, (event) => {
  if (!event.isDeleted && Array.isArray(event.value)) schedule = event.value;
});
```

The WebSocket needs Node.js 22 or later. Keep the minute-by-minute HTTP read running as well, so the page recovers after a connection drops. The query string carries the key, so make sure no proxy or logger records the WebSocket URL.

## Data format

The value is a JSON array with one object per show, in schedule order. Each object's keys are the column names below.

- **Numbers and checkboxes** come as JSON numbers and booleans (`3`, `true`).
- **Everything else, dates and times too,** comes as text exactly as the sheet displays it.
- **Empty rows and columns without a header** are left out.

The columns on 7 December 2026, with values as read from Cachearoo:

| Key | Holds | Example |
| --- | --- | --- |
| `date` | the show's date, year-month-day | `"2026-12-05"` |
| `start` | its start time, hours:minutes, Swedish time | `"12:50"` |
| `genre` | its sport | `"Futsal"` |
| `seriesName` | the series name | `"Svenska Futsalligan"` |
| `episodeName` | the episode name | `"FC Kalmar - Söder FK"` |
| `isLive` | `true` for a live broadcast, `false` for a rerun | `true` |
| `seriesImage` | the series image: a full image URL, or `""` when there is none | `"https://cdn.sesport.sesame-streams.com/6660…fdfc"` |
| `episodeImage` | the episode image, the same way | `""` |

`date` and `start` carry no time zone: they are Swedish local time (CET/CEST). Image URLs point to Elmo's CDN and are served without a key.

The response will always contain a `seriesImage`; however, it is expected that the `episodeImage` is used if it exists.

The website should skip unknown keys and cope with missing ones. Changes to headers are agreed with the web developer first.

## Rotating and revoking the key

A key works until someone deletes it in Elmo's Access Keys page; it has no expiry date. Replace it once a year, when someone with access to it leaves, and at once if it may have leaked.

**Planned rotation** (no downtime):

1. The seSport team creates a new playout key, named with the new month, and hands it over.
2. The web developer puts the new key in the server's secret store and redeploys or restarts.
3. Both check that the page still updates after the next publish from the schedule.
4. The seSport team deletes the old key in Access Keys.

**If the key may have leaked** (seen in a repository, a log, a browser, a message):

1. The seSport team deletes the key in Access Keys at once. From then on the website keeps showing its last cached copy.
2. They create a new key and hand it over; the web developer deploys it.
3. Remove the key from wherever it leaked; in a git repository that means rewriting its history, not just a new commit.

The key can only read, so a leak exposes data but can't change the schedule or what goes on air.

## Checklist before going live

**seSport team**

- [x] A playout key named for the website exists in Access Keys; no service key was handed out.
- [ ] The key was sent through a password manager or a one-time link.
- [x] Someone has published from the schedule so `comingup-web` exists.

**Web developer**

- [ ] The key is in the server's secret store as `CACHEAROO_KEY`, not in the repository, the browser or the logs.
- [ ] A request from the server returns 200 and an array of shows.
- [ ] The server reads on a schedule and serves pages from its cached copy.
- [ ] With a wrong key the page keeps showing the last schedule, and someone is told.
- [ ] Every value from the schedule is escaped when it is printed.
- [ ] The browser's network tab shows no request to Cachearoo when the public page loads.

**After launch**

- [ ] The page changes after the next publish from the schedule. If Access Keys shows a "last used" time for the website key, it keeps moving too.
