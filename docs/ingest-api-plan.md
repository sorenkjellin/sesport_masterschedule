# Plan: an API for suppliers to deliver videos to Video Inbox

Status: phase 1 (the documentation for Sportway) written; phases 2 and 3 live (services/ingest-api,
docs/ingest-api.md), with intentions, since 2026-12-05. Phase 4 (review from the Delivery Log,
Video Assets' columns, post-deploy checks) built 2026-12-05. Before Sportway uses it:
ingest.sesport.tv.

External suppliers deliver clips over HTTPS, with metadata, and ask how each clip is doing. A
delivered clip ends up in **Inbox/Video** like any other upload: listed in Video Inbox, mailed
about, probed, validated against Video Profiles, viewed, trimmed, converted and moved with the
Action column. The API adds a way in and a way to report back. It does not add a second pipeline.

The first supplier is **Sportway**: H.264 and H.265, 15–25 Mbit, at most one hour. That is up to
about 11 GB per clip (25 Mbit × 3600 s).

## Decisions

- **The video never passes through our code.** The API hands out an upload address in a Cloud
  Storage bucket. The supplier sends the file straight there, in chunks, and can resume after a
  dropped connection. (Cloud Run takes about 32 MB per request, far below a clip.) A job then copies
  it into Inbox/Video and deletes it from the bucket.
- **Two verdicts, kept apart:**
  - **technical**: automatic, from probing and the profiles. It is what the supplier asked about:
    can we take this file?
  - **review**: what a person chose in the Action column (moved to production, or deleted). It is
    reported, but it may come days later, or never.
- **A clip that fails the technical check stays in the inbox.** Sometimes there is no other copy,
  and the content is worth converting at some cost in quality (for example 23.976 → 50 fps). A
  person decides. The supplier sees *not accepted* and the reasons, and can deliver a better file.
- **The supplier says what a clip is for; we check it against that.** `metadata.intention` is one
  of the Video Profiles (column A), listed by `GET /v1/intentions`, and the clip is validated
  against that profile only, instead of against every profile to find which it happens to meet. It
  may be left out or be another value: the clip is then received, marked *Missing valid
  intention*, and can only be deleted until someone at seSPORT chooses an intention in Video Inbox
  (column D). Clips uploaded by hand get theirs the same way. The verdict names the intention, and
  `reasons` say what that profile requires. The rest of the delivered metadata moved from columns
  R–X into the note on the clip's name, to keep Video Inbox readable. (Decided 2026-12-05.)
- **Required metadata:** title, rights and sport. Editor, league and description are optional.
  (Decided 2026-12-04.)
- **Sport and league are suggested from the master schedule, but free text is allowed.** The lists
  are the master schedule's **Program** tab: sports in column A and their leagues in column B, as
  the Kalender dropdowns use them. `GET /v1/sports` gives them to the supplier. A value that is not
  in the list is accepted, and the answer carries a note saying so, so a typo is visible on both
  sides. Upper and lower case do not matter when matching, and a match is stored as spelled in the
  list. (Decided 2026-12-04.)
- **Rights are structured:** territories, platforms, from date and to date. Whatever is left out
  means *all*: no territories means every territory, no dates means no limit. So `"rights": {}` means
  all rights, but it must still be sent. (Decided 2026-12-04.)
- **All metadata goes with the clip into production; Video Assets shows the editorial fields.** The
  metadata is stored on the Drive file, so it is kept when the Action column moves it. Video Assets
  gets columns for Supplier, Title, Sport, League, Rights, Editor and Description. The technical
  results are not shown there: the inbox checks were passed on the way in. (Decided 2026-12-04.)
- **Every delivered clip is mailed about**, as every upload to the inbox is today. The mail also
  names the supplier and the title. (Decided 2026-12-04.)
- **One key per supplier.** The supplier sends it as `Authorization: Bearer <key>`. We keep only
  its hash, in Secret Manager. A supplier can be turned off on its own, and its name goes with
  every clip it delivers.
- **Delivering again is safe.** A supplier's own `externalId` is unique per supplier. Posting the
  same one again returns the same delivery, never a second clip. A new version of a clip gets a new
  `externalId`.
- **The address is `https://ingest.sesport.tv`**, through a load balancer (a fixed IP address and a
  certificate Google renews; about $20 a month). Testing can use the service's own run.app address.
  Uploads go to `storage.googleapis.com`, so a supplier that limits outgoing traffic must allow both.
  A colleague handles the DNS record. (Decided 2026-12-04.)
- **Where it runs:** a new Cloud Run service, `services/ingest-api`, in the Internal project next
  to video-proxy and media-probe, since it writes to the same Drive folders. It reads the master
  schedule's Program tab through a Viewer share of that spreadsheet with its service account. That
  is a file share: the master schedule's Apps Script project stays on the External project and is
  not linked to the Internal one.

## The API

Versioned under `/v1`, JSON in and out, times in UTC (ISO 8601), dates as `YYYY-MM-DD`.

### `GET /v1/sports`: the suggested sports and leagues

```json
{ "sports": [ { "name": "Trav", "leagues": ["Elitloppet", "V75"] },
              { "name": "Handboll", "leagues": ["Handbollsligan", "SHE"] } ] }
```

Read from the Program tab, cached for a few minutes.

### `POST /v1/deliveries`: announce a clip

```json
{
  "externalId": "SW-2026-001234",
  "filename": "Elitloppet_final.mp4",
  "size": 9437184000,
  "md5": "base64 md5 of the file (recommended; without it only the size is checked)",
  "metadata": {
    "title": "Elitloppet 2026 – final",
    "sport": "Trav",
    "league": "Elitloppet",
    "editor": "Anna Andersson",
    "description": "The final, from the parade to the prize-giving. 52 min.",
    "rights": {
      "territories": ["SE", "NO", "DK", "FI"],
      "platforms": ["linear", "streaming"],
      "from": "2026-12-05",
      "to": "2027-05-31"
    }
  },
  "callbackUrl": "https://api.sportway.example/sesport/callback"
}
```

The answer is `201`, or `200` when the `externalId` is already known:

```json
{ "id": "dlv_7Q2…", "status": "awaiting_upload",
  "uploadUrl": "https://storage.googleapis.com/upload/…", "uploadExpires": "2026-12-11T10:00:00Z",
  "notes": [] }
```

`notes` lists values that are accepted but not matched, e.g. `League "Elitlopet" is not in our list
for Trav`.

These are refused before anything is uploaded:

- `400` when title, sport or rights is missing, or a field is too long (see the limits below).
- `400` when the rights are not valid: an unknown territory or platform, a date that cannot be
  read, or `to` before `from`.
- `413` over the supplier's size limit (Sportway: 15 GB).
- `415` for an extension or type the supplier may not send (Sportway: .mp4, .mov).

**Field limits.** Each field is stored on the Drive file as a Drive property, and Drive allows 124
bytes per property, key included. So:

- title, sport, league and editor: at most 100 characters (fewer with å, ä, ö, which take two bytes);
- description: at most 2,000 characters. It goes in the file's Drive *description*, which has room.

**Rights values:**

- territories are ISO 3166 country codes (`SE`, `NO` …);
- platforms are one or more of `linear`, `streaming`, `social`. That list is suggested; see
  question 1 below.

### Uploading

The supplier sends the file to `uploadUrl` with `PUT`: in one request, or in chunks with
`Content-Range`, resuming from what Cloud Storage says it has. This is Cloud Storage's standard
resumable upload, so any HTTP client works and Google's client libraries can do it for them. The
address works for a week and only for this file.

The supplier does not need to say when it is done. Cloud Storage tells the service when the upload
is complete. The service checks the size and the md5, then copies the file to Inbox/Video.

### `GET /v1/deliveries/{id}`: how it is doing

Also `GET /v1/deliveries?externalId=…`.

```json
{
  "id": "dlv_7Q2…", "externalId": "SW-2026-001234", "status": "checked",
  "received": "2026-12-04T10:41:00Z",
  "metadata": { "…": "as delivered, with sport and league as matched" },
  "notes": [],
  "technical": {
    "accepted": false,
    "intention": "Editorial stories",
    "reasons": ["Frame rate should be 50 (is 23.976)"],
    "probe": { "duration": "0:52:10", "codec": "H.264 High", "width": 1920, "height": 1080,
               "frameRate": 23.976, "scan": "progressive", "mbit": 21.4, "audio": "stereo (2 ch)" }
  },
  "review": { "state": "pending" }
}
```

`status` moves through:

| status | meaning |
|---|---|
| `awaiting_upload` | announced; no complete file yet |
| `received` | the file is complete; size and md5 match |
| `in_inbox` | copied to Inbox/Video; waiting to be probed |
| `checked` | probed and validated: `technical` is filled in |
| `failed` | with `error`: md5 mismatch, not a video, could not be probed, upload address expired |

`technical.accepted` is true when the clip meets the profile of its intention, which `intention`
names, and `reasons` are the same texts Video Inbox shows on a clip that does not. When a profile or
the intention is changed, the clip is checked again, so the answer can change while it is in the
inbox.

`review.state` is one of:

- `pending`;
- `accepted`: moved to a production folder;
- `rejected`: deleted;
- `replaced`: a trimmed or converted clip made from it went to production instead.

### Callbacks

When `callbackUrl` is given, the same object as the `GET` is `POST`ed there every time `status`,
`technical` or `review` changes. It is signed with an HMAC of the body in the `X-Sesport-Signature`
header, using a secret given to the supplier with its key. A failed callback is retried with
growing gaps for a day. The `GET` is always the truth, so a supplier can poll instead.

## Where the metadata goes

- **The delivery**, metadata and status, is stored as `deliveries/<id>.json` in the bucket. That is
  what the API reads and the callbacks send.
- **On the Drive file**, kept when it is moved:
  - as Drive properties: `sesport.delivery`, `sesport.supplier`, `sesport.externalId`,
    `sesport.title`, `sesport.sport`, `sesport.league`, `sesport.editor`, `sesport.territories`
    (`SE,NO,DK,FI`, empty for all), `sesport.platforms`, `sesport.rightsFrom` and `sesport.rightsTo`;
  - the description as the file's Drive description.
- **Video Inbox:** new columns **Supplier**, **Title**, **Sport**, **League**, **Rights**, **Editor**
  and **Description**, next to the technical ones.
- **Video Assets:** the same columns, read from the file's properties in the request it already
  makes per folder. **Rights** is shown as one line, e.g. `SE, NO, DK, FI · linear, streaming ·
  2026-12-05 – 2027-05-31`, or `All`.

Uploads by hand leave these columns empty. Filling them in by hand in Video Assets is not part of
this plan.

## How the verdict gets back to the API

Probing (media-probe) and validation (the Asset Manager's validation.js) already run for every
inbox clip. The service reads the verdict from Video Inbox itself, every minute (Cloud Scheduler →
`POST /internal/sweep`): the "Approved for:" note, the notes on failing cells, Probe status. So there
is one validation, the one people see in the sheet, and the supplier gets the same answer.
(Decided 2026-12-05, instead of the Asset Manager calling a private endpoint: no change to the
Asset Manager and no new way in, only a Viewer share of its spreadsheet. The cost: the service
depends on Video Inbox's headers and notes.)

## Phases

1. **The documentation, shared with Sportway before anything is built** (decided 2026-12-04).
   - `docs/ingest-api/openapi.yaml`: the API, exactly.
   - `docs/ingest-api/supplier-guide.md`: a guide for Sportway's developers, with curl examples,
     their limits, and questions for them.
   - `tools/ingest-client/`: an upload client written from the guide alone, as a supplier would
     (pick a clip, enter metadata, upload, follow), with a mock receiver to try it. Trying the guide's
     curl examples against the mock found that the resume command needed `-H "Transfer-Encoding:"`
     (fixed). When the receiver is built, the client is the first test of it.
   - Their answers may change the API. Better to change it on paper than in code that has to hold
     up in daily use.
2. **Delivery into the inbox.**
   - The bucket, the service with `GET /v1/sports`, `POST` and `GET` for deliveries, and Sportway's key.
   - The copy job: md5 check, then to Inbox/Video with properties and description.
   - The new Video Inbox columns, and the supplier and title in the new-clip mail.
   - `status` up to `in_inbox`.
   - Test with a real 1-hour file from Sportway.
3. **The technical verdict.**
   - The Asset Manager reports validation, and the `GET` shows `checked` with `technical`.
   - Callbacks with signatures and retries.
4. **Into production.**
   - `review` from the Action column, including `replaced` for trimmed and converted clips. A
     trimmed or converted clip takes over the original's metadata (done 2026-12-05: the
     video-proxy job copies the intention, the `sesport.*` delivery properties, `sesport.delivery`
     included, and the supplier's description). So several files can carry one delivery's id:
     `review` must tell the original from its copies.
     Built: the Action column writes a **Delivery Log** tab (Role original or copy, by
     `sesport.copyOf`), which the sweep reads (services/ingest-api/src/review.js). A clip moved or
     deleted in Drive itself is not logged: its review stays pending.
   - The editorial columns in Video Assets: built as columns I–P (Intention and the delivery's
     metadata); the probe results there are the note on the name. (Decided 2026-12-05.)
   - Post-deploy checks: `scripts/check-ingest-api.sh`, run after every deploy.

## Still open (not blocking phase 1)

1. **Platforms:** is `linear`, `streaming`, `social` the right list, or do you split streaming
   (AVOD, SVOD, FAST)?
2. **Territory groups:** are country codes enough, or should `NORDIC` and the like be allowed as
   shorthand?
3. **Rights in the schedule:** should the master schedule later warn when a clip is scheduled
   outside its rights dates? That would need the rights to reach the master schedule, without
   linking the two projects.
