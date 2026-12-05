# User tests: ingest API (suppliers delivering videos)

Tests a person does with the live receiver (docs/ingest-api.md), beyond the unit tests. Tick a
test when it has passed; untick it when a change affects it. The deliveries are made with the
supplier's client, `tools/ingest-client/upload.js`, and Sportway's key:

```sh
SESPORT_INGEST_API=https://ingest-api-18989796213.europe-north1.run.app \
SESPORT_INGEST_KEY="$(cat ~/ingest-key-Sportway.txt)" node tools/ingest-client/upload.js
```

Each test delivery lands in the real Inbox/Video and is mailed about: delete it afterwards with the
Action column.

## Phase 2: into the inbox

- [x] **1. A delivery reaches the inbox.** Deliver a short clip. *Expect:* the client ends with
      `in_inbox` within a minute or so; the clip is in Inbox/Video in Drive, with the description
      under its details; within a minute, the usual new-asset mail and a row in Video Inbox, probed
      and validated like any upload.
- [ ] **2. Sport and league from the master schedule.** Start the client without `--metadata`.
      *Expect:* the sports and leagues listed are the master schedule's Program tab. Type a league
      that is not there: the delivery is accepted, with a note naming it.
- [ ] **3. A wrong key is refused.** Run the client with `SESPORT_INGEST_KEY=wrong`. *Expect:* 401,
      "no key, or a key that is not valid"; nothing in the inbox.
- [ ] **4. Delivering the same clip again.** Run the client again with the same `--external-id`.
      *Expect:* "Already announced", the same delivery id, and no second clip in the inbox.
- [ ] **5. A big clip, resumed.** Deliver a clip of several GB and break the connection during the
      upload (switch Wi-Fi off for half a minute). *Expect:* the client says the connection broke,
      resumes where it was, and the delivery ends `in_inbox` with the whole file.
- [ ] **6. The metadata in Video Inbox and the mail.** Deliver a clip with all fields filled.
      *Expect:* its Intention (D) is the one delivered; the note on its name has Supplier, Title,
      Sport, League, Rights (one line, e.g. "SE · linear, streaming · 2026-12-05 – 2027-05-31"),
      Editor and Description, a line each; a clip uploaded by hand has no such note. The new-asset mail has "Delivered by: Sportway (…)", the
      title and the sport under the file.

## Phase 3: the verdict and callbacks

- [x] **7. The verdict.** Deliver a 23.976 fps clip, then `upload.js status <id>` a few minutes
      later. *Expect:* `checked`, `accepted: false`, the reasons Video Inbox shows on the clip
      ("Frame rate should be 50"), and `probe` matching its columns. A clip that meets a profile:
      `accepted: true` with the profile's name. (Passed before intentions; test 11 covers them.)
- [x] **8. The verdict follows the profiles.** Change a profile so the clip passes (or fails).
      *Expect:* within a couple of minutes the delivery's `technical` says so too.
- [ ] **9. Callbacks.** Deliver with a `callbackUrl` you can watch (e.g. a webhook.site address).
      *Expect:* a POST for each change (received, in_inbox, checked), with `X-Sesport-Signature`
      that checks out with the callback secret (the guide's Node or Python snippet).
- [x] **10. Leaving the inbox.** Move or delete the clip with the Action column. *Expect:* the
      delivery keeps its last verdict; no more callbacks.

## Intentions

- [ ] **11. Deliver with an intention.** Start the client without `--metadata`. *Expect:* it lists
      the intentions (Video Profiles, column A) to pick from by number. After the verdict, `status`
      shows `accepted` for that intention, or the reasons from that profile only.
- [ ] **12. No intention, or an unknown one.** Deliver one clip without an intention and one with
      "Highlights". *Expect:* the second's `notes` say "Intention "Highlights" is not one of ours …";
      both end `checked`, not accepted, reason "Missing valid intention".
- [ ] **13. We set the intention.** For the clip from 12, choose an intention in Video Inbox.
      *Expect:* within a couple of minutes, `status` shows the verdict for that intention.
- [ ] **14. `GET /v1/intentions`.** `curl -s -H "Authorization: Bearer $KEY" $API/v1/intentions`.
      *Expect:* the Video Profiles' names; a profile added in the sheet appears within 5 minutes.


## Phase 4: what our editors did (review)

- [x] **15. Moved to production.** Deliver a clip that its intention approves; move it to a Video
      subfolder with the Action column. *Expect:* the Delivery Log has a row (original, accepted,
      the folder, you); within a couple of minutes `status` shows `review: accepted`, and a callback
      says so. *(Passed 2026-12-05; the callback is untested until Sportway has a callbackUrl.)*
- [x] **16. Deleted.** Deliver a clip and delete it with the Action column. *Expect:* a row
      (original, rejected); `review: rejected`.
- [ ] **17. Replaced.** Deliver a clip, trim it (Spara), delete the original, and move the trimmed
      clip to production. *Expect:* two rows (original rejected, copy accepted); `review` goes
      `rejected`, then `replaced`.
- [ ] **18. The post-deploy checks.** `SESPORT_INGEST_KEY="$(cat ~/ingest-key-Sportway.txt)"
      scripts/check-ingest-api.sh`. *Expect:* every line PASS.
