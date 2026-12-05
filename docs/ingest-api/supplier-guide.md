# Deliver video to seSPORT: a guide for suppliers

**Draft for review, December 2026. Nothing here is live yet.** The exact API is in `openapi.yaml`,
which loads into Swagger UI, Postman or Insomnia.

## In short

1. **Announce** the clip with its metadata: `POST /v1/deliveries`. You get an upload address back.
2. **Upload** the file to that address with `PUT`. Large files can be sent in chunks and resumed.
3. **Follow it:** `GET /v1/deliveries/{id}`, or let us call your server. Within minutes of the
   upload you see whether the file meets our technical requirements and, if not, why. Later you
   see whether our editors took it into our library.

Everything is HTTPS with JSON. Times are UTC (ISO 8601); dates are `YYYY-MM-DD`.

## What you get from us

- **The address** of the API: `https://ingest.sesport.tv` (not live yet).
- **Your key**, sent as `Authorization: Bearer <key>` with every request. Keep it secret. If it
  leaks, tell us and we will replace it.
- **A callback secret**, only if you want callbacks (see "Callbacks").

**If your network only lets traffic out to approved hosts**, allow HTTPS (port 443) to both:

- `ingest.sesport.tv`: the API;
- `storage.googleapis.com`: where the files are uploaded (Google Cloud Storage).

The examples below use these shell variables:

```sh
API=https://ingest.sesport.tv
KEY=your-key
```

## 1. Announce the clip

Ask for the suggested sports and leagues, and the intentions (what a clip can be for), once in a
while:

```sh
curl -s -H "Authorization: Bearer $KEY" $API/v1/sports
curl -s -H "Authorization: Bearer $KEY" $API/v1/intentions
```

```json
{ "sports": [ { "name": "Fotboll", "leagues": ["Fotbollsettan", "Elitettan"] } ] }
{ "intentions": ["Graphics with alpha", "Titles, Bumpers, Promos, Commercials", "Editorial stories"] }
```

Then announce each clip:

```sh
curl -s -X POST $API/v1/deliveries \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "externalId": "SW-2026-001234",
    "filename": "Fotbollsettan_morgondagens_stjarnor.mp4",
    "size": 9437184000,
    "md5": "1B2M2Y8AsgTpgAmY7PhCfg==",
    "metadata": {
      "title": "Morgondagens Stjärnor 2026",
      "sport": "Fotboll",
      "league": "Fotbollsettan",
      "intention": "Editorial stories",
      "editor": "Emil Persson",
      "description": "Hela matchen plus intervjuer och highlights.",
      "rights": { "territories": ["SE", "NO", "DK", "FI"], "platforms": ["linear", "streaming"],
                  "from": "2026-12-05", "to": "2027-05-31" }
    }
  }'
```

```json
{ "id": "dlv_7Q2mX9", "externalId": "SW-2026-001234", "status": "awaiting_upload",
  "uploadUrl": "https://storage.googleapis.com/upload/storage/v1/b/…",
  "uploadExpires": "2026-12-11T10:00:00Z", "notes": [], "…": "…" }
```

### The fields

| Field | | |
|---|---|---|
| `externalId` | required | Your own id for the clip, unique among your deliveries. Sending the same one again returns the same delivery instead of a second clip, so a request that timed out can simply be repeated. A new version of a clip needs a new id. |
| `filename` | required | With its extension. |
| `size` | required | In bytes. |
| `md5` | recommended | The base64 MD5 of the whole file: `openssl md5 -binary FILE \| base64`. A file that arrives damaged is then refused instead of reaching our editors. Without it, we check only the size. |
| `metadata.title` | required | Up to 100 characters. |
| `metadata.sport` | required | Preferably a name from `/v1/sports`. |
| `metadata.league` | optional | Preferably one of that sport's leagues. |
| `metadata.intention` | recommended | What the clip is for: one of `/v1/intentions`. The clip is checked against that profile (see "Technical requirements"). |
| `metadata.editor` | optional | Who edited the clip. |
| `metadata.description` | optional | A short description of the content, up to 2,000 characters. |
| `metadata.rights` | required | See below. |
| `callbackUrl` | optional | See "Callbacks". |

**Sport and league** may be other values than ours. They are accepted, and `notes` says so:
`League "Ftbollsettan" is not in our list for Fotboll`. That way a typo is seen on both sides.

**The intention** decides which of our technical profiles the clip must meet. A clip without one,
or with a value that is not on our list, is received, but not accepted until we have set its
intention ourselves; `notes` says so for a value we do not know.

**Title, sport, league, intention and editor** are stored with the file in a way that counts bytes, not
characters: å, ä, ö and other letters outside A–Z count twice. A value that does not fit is refused
with a message, never cut short.

### Rights

```json
"rights": { "territories": ["SE", "NO"], "platforms": ["linear"], "from": "2026-12-05", "to": "2027-05-31" }
```

- `territories`: ISO 3166 country codes.
- `platforms`: any of `linear`, `streaming`, `social`.
- `from` and `to`: the first and last day the clip may be used.

Anything left out means *all*: no territories means everywhere, no dates means no limit. So
`"rights": {}` grants everything. It must still be sent, so that it is always a choice.

### When the announcement is refused

| Status | Why |
|---|---|
| `400` | A required field is missing, too long, or not valid (e.g. `to` before `from`). `errors` lists every problem. |
| `401` | No key, or the key is not valid. |
| `413` | The file is larger than your limit. |
| `415` | A file type you may not send. |

```json
{ "errors": ["metadata.title is required", "metadata.rights.to is before metadata.rights.from"] }
```

## 2. Upload the file

`uploadUrl` takes the file for 7 days, and only this file. It is Google Cloud Storage's resumable
upload, so Google's client libraries and most upload tools handle it. No key is needed: the address
itself is the permission, so do not share or log it.

**In one go:**

```sh
curl -X PUT --upload-file Fotbollsettan_morgondagens_stjarnor.mp4 "$UPLOAD_URL"
```

`200` or `201` means the whole file arrived.

**Resuming after a break.** Ask how much arrived:

```sh
curl -i -X PUT -H "Content-Length: 0" -H "Content-Range: bytes */9437184000" "$UPLOAD_URL"
```

A `308` answer with `Range: bytes=0-4999999999` means the first 5,000,000,000 bytes arrived (no
`Range` header: nothing did). Send the rest from there:

```sh
tail -c +5000000001 Fotbollsettan_morgondagens_stjarnor.mp4 | curl -X PUT -T - \
  -H "Transfer-Encoding:" -H "Content-Length: 4437184000" \
  -H "Content-Range: bytes 5000000000-9437183999/9437184000" "$UPLOAD_URL"
```

`-H "Transfer-Encoding:"` matters: reading from a pipe, curl otherwise sends the data in HTTP chunks
*and* a `Content-Length`, which HTTP does not allow, and the request is refused (`400`).

**In chunks.** Each chunk except the last must be a multiple of 256 KiB; 64 MiB or more works
well. A `308` means "send the next one"; `200` or `201` after the last means done.

If the address expires before the file is complete, `POST` the same `externalId` again to get a new
one.

## 3. Follow the delivery

```sh
curl -s -H "Authorization: Bearer $KEY" $API/v1/deliveries/dlv_7Q2mX9
# or by your own id:
curl -s -H "Authorization: Bearer $KEY" "$API/v1/deliveries?externalId=SW-2026-001234"
```

```json
{
  "id": "dlv_7Q2mX9", "externalId": "SW-2026-001234", "status": "checked",
  "received": "2026-12-04T10:41:00Z", "updated": "2026-12-04T10:44:12Z",
  "metadata": { "…": "as you sent it" }, "notes": [],
  "technical": {
    "accepted": false,
    "intention": "Editorial stories",
    "reasons": ["Frame rate should be 50"],
    "probe": { "duration": "0:52:10", "container": "mp4", "codec": "H.264 High", "width": 1920,
               "height": 1080, "frameRate": 23.976, "scan": "Progressive", "mbit": 21.4,
               "bitDepth": 8, "alpha": "No", "audio": "stereo (2 ch)" }
  },
  "review": { "state": "pending" }
}
```

### `status`

| | |
|---|---|
| `awaiting_upload` | Announced; the complete file has not arrived. It can also show for a few seconds after the upload has finished, until we have registered the file. |
| `received` | The complete file arrived; its size (and MD5) match. |
| `in_inbox` | With us; being analysed. Usually a few minutes. |
| `checked` | Analysed: `technical` says whether we can take the file. |
| `failed` | Something went wrong; `error` says what. Deliver again with a new `externalId`, except when the upload address expired: then `POST` the same `externalId` again for a new address. |

### `technical`: can we take the file?

`accepted` is `true` when the file meets the technical profile of its `intention`. When it is
`false`, `reasons` says what to change (`Frame rate should be 50`, `Max Mbit is 40`), or
`Missing valid intention` when the clip has none we know, and `probe` shows what we found.

A file that is not accepted is **not deleted**. Our editors may still convert it, at some cost in
quality, if the content cannot be had any other way. A corrected file is always better: deliver it
with a new `externalId`. The answer can change while the clip is with us: if our requirements
change, or if we set or change its intention.

### `review`: what our editors did

| | |
|---|---|
| `pending` | Not decided yet. This can take days. |
| `accepted` | Taken into our library. |
| `rejected` | Deleted. |
| `replaced` | An edited or converted copy was taken in instead. |

## Technical requirements

- File types: `.mp4`, `.mov`
- Largest file we will accept: 15 GB

seSPORT defines profiles to frame quality requirements, one per intention: a clip is checked
against the profile of the intention it was delivered with. Profiles may be added, altered or
deleted; `/v1/intentions` always lists the current ones. At the date of this document the video
profile list looks as follows:

| Profile name | Max duration | Frame rate | Width | Height | Codec | Min Mbit | Max Mbit | Scan | Bit depth | Alpha | Audio |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Graphics with alpha | 0:00:30 | 50 | 1920 | 1080 | ProRes 4444 | 450 | 700 | Progressive | 8/10/12 | Yes | none / stereo (2ch) |
| Titles, Bumpers, Promos, Commercials | 0:01:30 | 50 | 1920 | 1080 | ProRes 422 | 70 | 260 | Progressive | 8/10 | No | none / stereo (2ch) |
| Editorial stories | 2:00:00 | 50 | 1920 | 1080 | H.264\*/H.265\* | 12 | 40 | Progressive | 8/10 | No | stereo (2ch) |

## Callbacks

Rather than polling, give a `callbackUrl` (https) when announcing. We then `POST` the same JSON as
the `GET` there whenever `status`, `technical` or `review` changes.

- Answer with any `2xx` within 10 seconds. Otherwise we retry, with growing gaps, for 24 hours.
- A callback can arrive more than once, or out of order. Use `updated`, or `GET` the delivery: the
  `GET` is always the truth.
- Check that it came from us: `X-Sesport-Signature` is `sha256=` and the hex HMAC-SHA256 of the raw
  body, keyed with your callback secret.

```js
// Node.js
const crypto = require('node:crypto');
function fromSesport(rawBody, header, secret) {
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return header.length === expected.length && crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}
```

```python
# Python
import hmac, hashlib
def from_sesport(raw_body: bytes, header: str, secret: bytes) -> bool:
    expected = "sha256=" + hmac.new(secret, raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(header, expected)
```

Polling is fine too: every few minutes while a delivery is not `checked`, and then now and then for
`review`.
