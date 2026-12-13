# The ingest API: suppliers delivering videos

How the receiver works and how to set it up. What suppliers see is in
docs/ingest-api/supplier-guide.md and openapi.yaml; the plan and its decisions in
docs/ingest-api-plan.md. The code is `services/ingest-api`.

## How it works

1. A supplier announces a clip (`POST /v1/deliveries`). The service checks it, matches sport and
   league to the master schedule's **Program** tab, saves the delivery as
   `deliveries/<id>.json` in the bucket, and asks Cloud Storage for an upload address for
   `uploads/<id>/<filename>`, of exactly the announced size.
2. The supplier uploads straight to Cloud Storage. The service never handles the file.
3. When the upload is complete, Cloud Storage tells Pub/Sub, and Pub/Sub tells the service
   (`POST /internal/uploaded`, with a token Google signs). Reading the delivery (`GET`) also looks
   for the finished file, so a delivery moves on even if a message is lost.
4. The service checks the size and the MD5 (`received`, or `failed`), and starts the copy job
   (`ingest-copy`) for that delivery.
5. The job copies the file into **Inbox/Video** in 64 MiB pieces, with the metadata on it as Drive
   properties (`sesport.supplier`, `sesport.title`, `sesport.intention` …) and the description as
   its Drive description.
   Then it deletes the upload from the bucket (`in_inbox`). From there the inbox works as for any
   upload: the watcher lists it, mails about it, probes and validates it.
6. **In the Asset Manager,** Video Inbox shows the supplier's intention in **Intention** (column D),
   which the clip is validated against (docs/video-validation.md), and the rest of the metadata in
   the note on its name, a line each (**Supplier**, **Title**, **Sport**, **League**, **Rights**,
   **Editor**, **Description**), read from the file on every rebuild; rights on one line, e.g.
   `SE, NO · linear, streaming · 2026-12-05 – 2027-05-31`, or `All`. The new-asset mail names the supplier, the supplier's id, the title, sport and league
   under the file (apps/video-assets/src/inbox.js).

Each change to a delivery is written only if nobody changed it in between (Cloud Storage's
generation preconditions), so two requests, or the service and the job, never overwrite each
other, and the copy job is started once.

**The verdict (phase 3).** Every minute, Cloud Scheduler calls `POST /internal/sweep` (with a
token Google signs for `ingest-push`). For each open delivery (`open/<id>` in the bucket: in the
inbox, or with a callback waiting), the service reads the Asset Manager's **Video Inbox** and
takes the verdict people see there (src/verdict.js):

- "Approved for: <intention>" on the first line of the note on the name: `checked`, accepted, for
  that intention;
- notes on failing cells ("Frame rate should be 50", or "Missing valid intention" on Intention):
  `checked`, not accepted, with those reasons;
- Probe status "Error: …" or "Not a video": `failed`;
- not probed or not validated yet, or not listed yet: it waits.

The verdict follows the profiles, and the intention if someone changes it, while the clip is in
the inbox. `GET /v1/intentions` lists Video Profiles' column A, read with the same share. When its row is gone (moved or
deleted), the delivery keeps its last verdict and is closed. **Callbacks:** any change a supplier can
see is POSTed to its `callbackUrl` (the delivery as GET shows it), signed with the supplier's
callback secret (`X-Sesport-Signature`), retried after 1, 2, 4 … minutes (at most 2 hours apart)
for 24 hours.

**What our editors did: `review` (phase 4).** When the Action column moves or deletes a delivered
clip in Video Inbox, the Asset Manager writes a row in its **Delivery Log** tab: time, delivery,
Drive file, name, Role (*original*, or *copy* for a clip trimmed or converted from it, which carries
`sesport.copyOf`), Outcome (*accepted* or *rejected*), folder and who (apps/video-assets/src/
deliveryLog.js). Each sweep reads the log first (src/review.js) and works out each delivery's
`review`: the original moved to production → `accepted`; else a copy moved → `replaced`; else the
original deleted → `rejected`. A change is called back like any other, also for a delivery already
closed. `reviews.json` in the bucket remembers what was applied. A clip deleted in Drive itself, not
with the Action column, is not in the log: its review stays `pending`.

**In Video Assets** (production), a clip's Intention and its delivery's metadata are columns I–P
(Intention, Supplier, Title, Sport, League, Rights, Editor, Description), and its probe results the
note on its name, a line each (apps/video-assets/src/videos.js). Each row stays one line: Title shows its
first 15 characters and "...", Rights only its dates, Description its first line; a cell cut short
has the whole value as its note.

**Keys.** Each supplier has a key. Only its SHA-256 is stored, in the Secret Manager secret
`ingest-suppliers`, which Cloud Run mounts as a file. A supplier sees only its own deliveries.

## One-time setup

In the Internal Cloud project (where video-proxy and media-probe run), below `PROJECT`; region
`europe-north1`. Choose a bucket name, e.g. `PROJECT-ingest`, below `BUCKET`.

1. **APIs:** Cloud Run, Cloud Build, Artifact Registry, Secret Manager, Pub/Sub, Drive and Sheets.

   ```sh
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
     secretmanager.googleapis.com pubsub.googleapis.com drive.googleapis.com sheets.googleapis.com --project PROJECT
   ```

2. **The bucket:** private, and uploads left over after 8 days deleted (an upload address works for 7).

   ```sh
   gcloud storage buckets create gs://BUCKET --project PROJECT --location europe-north1 \
     --uniform-bucket-level-access --public-access-prevention
   gcloud storage buckets update gs://BUCKET --lifecycle-file services/ingest-api/lifecycle.json
   ```

3. **The service account** (the service and the copy job): it may use the bucket, and start the
   copy job as itself.

   ```sh
   gcloud iam service-accounts create ingest-api --display-name "Ingest API" --project PROJECT
   gcloud storage buckets add-iam-policy-binding gs://BUCKET \
     --member serviceAccount:ingest-api@PROJECT.iam.gserviceaccount.com --role roles/storage.objectAdmin
   gcloud iam service-accounts add-iam-policy-binding ingest-api@PROJECT.iam.gserviceaccount.com --project PROJECT \
     --member serviceAccount:ingest-api@PROJECT.iam.gserviceaccount.com --role roles/iam.serviceAccountUser
   ```

   In Drive, share **Inbox/Video** with `ingest-api@PROJECT.iam.gserviceaccount.com` as
   **Contributor**, and **the master schedule spreadsheet** as **Viewer** (it reads the Program
   tab). That is a share of one spreadsheet, not a link between the two Cloud projects.

4. **The suppliers' keys.** For each supplier:

   ```sh
   node services/ingest-api/src/suppliers.js new Sportway
   ```

   It writes the key to `~/ingest-key-Sportway.txt` (only you can read it) and prints a line to put
   in a file `suppliers.json`, outside the repo:

   ```json
   { "suppliers": [ { "name": "Sportway", "keySha256": "…", "maxBytes": 16106127360, "types": [".mp4", ".mov"], "enabled": true } ] }
   ```

   Then store it, and let the service read it:

   ```sh
   gcloud secrets create ingest-suppliers --data-file suppliers.json --project PROJECT
   gcloud secrets add-iam-policy-binding ingest-suppliers --project PROJECT \
     --member serviceAccount:ingest-api@PROJECT.iam.gserviceaccount.com --role roles/secretmanager.secretAccessor
   ```

   Send the key to the supplier by a safe channel, then delete the file. Later changes (a new
   supplier, a new key, `"enabled": false`): `gcloud secrets versions add ingest-suppliers
   --data-file suppliers.json`, then deploy again so the service reads the new version.

5. **Deploy:**

   ```sh
   cp services/ingest-api/job.env.example services/ingest-api/job.env   # fill it in; not in git
   scripts/deploy-ingest-api.sh
   ```

   Then let the service start the copy job:

   ```sh
   gcloud run jobs add-iam-policy-binding ingest-copy --region europe-north1 --project PROJECT \
     --member serviceAccount:ingest-api@PROJECT.iam.gserviceaccount.com --role roles/run.jobsExecutorWithOverrides
   ```

6. **Pub/Sub: Cloud Storage tells the service when an upload is complete.** `URL` is the service's
   address, printed by the deploy.

   ```sh
   gcloud iam service-accounts create ingest-push --display-name "Ingest API pushes" --project PROJECT
   gcloud pubsub topics create ingest-uploads --project PROJECT
   gcloud storage buckets notifications create gs://BUCKET --topic ingest-uploads \
     --event-types OBJECT_FINALIZE --object-prefix uploads/ --payload-format json
   gcloud pubsub subscriptions create ingest-uploads-push --project PROJECT --topic ingest-uploads \
     --push-endpoint URL/internal/uploaded \
     --push-auth-service-account ingest-push@PROJECT.iam.gserviceaccount.com \
     --push-auth-token-audience ingest-api-push \
     --ack-deadline 60 --min-retry-delay 10s --max-retry-delay 600s
   ```

7. **Try it** with the supplier's client and the key from step 4:

   ```sh
   SESPORT_INGEST_API=URL SESPORT_INGEST_KEY="$(cat ~/ingest-key-Sportway.txt)" node tools/ingest-client/upload.js
   ```

   The delivery should end `in_inbox`, and the file appear in Inbox/Video (and in Video Inbox
   within a minute, with a mail).

8. **The verdict (phase 3).** Share **the Asset Manager spreadsheet** with
   `ingest-api@PROJECT.iam.gserviceaccount.com` as **Viewer**, set `INBOX_SPREADSHEET_ID` in
   job.env, and deploy. Then have Cloud Scheduler run the sweep every minute:

   ```sh
   gcloud services enable cloudscheduler.googleapis.com --project PROJECT
   gcloud scheduler jobs create http ingest-sweep --project PROJECT --location europe-west1 \
     --schedule "* * * * *" --uri URL/internal/sweep --http-method POST \
     --oidc-service-account-email ingest-push@PROJECT.iam.gserviceaccount.com --oidc-token-audience ingest-api-push \
     --attempt-deadline 120s
   ```

9. **A callback secret for each supplier that wants callbacks:**

   ```sh
   node services/ingest-api/src/suppliers.js callback-secret ~/ingest-suppliers.json Sportway
   gcloud secrets versions add ingest-suppliers --data-file ~/ingest-suppliers.json --project PROJECT
   scripts/deploy-ingest-api.sh
   ```

   The secret is in `~/ingest-callback-secret-Sportway.txt`: send it with the key, then delete it.

**Post-deploy checks:** `scripts/check-ingest-api.sh` (run at the end of every deploy) reads the
live setup: the service, the copy job, the bucket, its upload notices, the Pub/Sub push, the sweep
schedule and the supplier keys (names only). With `SESPORT_INGEST_KEY` set to a supplier's key, it
also reads the sports and intentions, which proves the two spreadsheet shares:

```sh
SESPORT_INGEST_KEY="$(cat ~/ingest-key-Sportway.txt)" scripts/check-ingest-api.sh
```

**The public address, `https://ingest.sesport.tv`:** `scripts/setup-ingest-domain.sh` puts the
service behind a global external Application Load Balancer (fixed IP address `ingest-api-ip`, a
Google-managed certificate, about $18 a month; the clips go straight to Cloud Storage and never pass
through it). sesport.tv's DNS is at Loopia: the subdomain `ingest` has an A record to that address
and no AAAA (its own subdomain overrides Loopia's `*` wildcard). `scripts/setup-ingest-domain.sh
status` shows what DNS answers and the certificate's state; the certificate is issued once DNS
points at the load balancer. Pub/Sub and the sweep schedule keep calling the run.app address.

## When something goes wrong

- **A delivery stays `received`.** The copy job did not start: is `ingest-api` allowed to run
  `ingest-copy` (step 5)? Reading the delivery tries again.
- **`failed`, "Copying the file into our inbox failed".** The reason is in the job's log in Cloud
  Run, and in the delivery's `internal.copyError` in the bucket. Most likely Inbox/Video is not
  shared with `ingest-api@…` (step 3). The upload stays in the bucket for 8 days.
- **Sports are empty.** The master schedule is not shared with `ingest-api@…`, or the Sheets API
  is off. The service logs "Sports not read from the master schedule".
- **`review` stays `pending`** although the clip was moved or deleted: was it done with the Action
  column (the Delivery Log has a row for it)? Moving or deleting in Drive is not seen. The service
  logs "<id>: review …" when it applies one.
- **401 for a key that should work.** Is its hash in the latest version of `ingest-suppliers`, and
  has the service been deployed since?
