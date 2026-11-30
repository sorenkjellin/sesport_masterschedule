# Viewing videos in the Asset Manager (Video → Visa vald video)

Select a row in **Video Assets** or **Video Inbox** and choose **Video → Visa vald video**. A
window plays the clip frame by frame, with its timecode, frame number and length, and in and out
points can be set to see the new length. Nothing is changed. These are phases 1 and 2 of
view-and-trim (docs/video-trim-plan.md).

## Setting in and out points

The second row of buttons marks the part of the clip to keep. Nothing is saved yet: saving the trim
is the next phase.

- **Sätt in** (I) and **Sätt ut** (O): the first and the last frame kept, at the frame shown. The kept
  part is marked on the bar.
- **⏮ and ⏭** (Home, End) go to the in and out points once they are set. Pressed again there, or
  with no points set, they go to the clip's first and last frame. Stepping and the bar go anywhere,
  also before the in point and after the out point.
- **Play** stops on the out point when it starts before it. Started on or after the out point, it
  plays to the end of the clip, or until stopped.
- **Rensa** (X) removes both points.
- **Ny längd**: from the in point to the out point, both frames included, as a timecode, with how
  much is cut beside it.
- **The profiles.** Below, in green, the profiles the new length passes, e.g. "Längden 0:29:12
  godkänns för: Editorial". Or in red, why it fails: "För lång (0:31:40): högst 0:30:00 för
  Editorial".
  - Only the profiles that allow everything else about the clip (its codec, frame rate and so on,
    from its stored probe results) are compared.
  - The rules are the Video Profiles tab's Min duration and Max duration, in whole seconds, as the
    sheet validates. So the untrimmed clip gets the same answer as in Video Inbox.

## How it works

Chrome cannot play ProRes or MXF, so the window plays a **proxy**: a small H.264 copy of the clip.

1. The Asset Manager (`apps/video-assets/src/player.js`) looks for the clip's proxy in a Cloud Storage
   bucket. The proxy is named by the Drive file ID and the content's MD5, so a new version of a
   clip gets a new proxy.
2. If there is none, it starts the Cloud Run job `video-proxy` (`services/video-proxy`). The window
   says "Gör en förhandsvisning av klippet… 42 %" while the job works.
   - The job reads the clip from Drive and makes the proxy with ffmpeg.
   - It writes the proxy and a small status file to the bucket.
   - A 30-minute ProRes clip takes a few minutes.
3. When the proxy is there, the window plays it through a link that works for an hour. If the window
   stays open longer, it fetches a new link and stays on the same frame.

The proxy has **exactly the frames of the original**:
- the same frame rate, with no frames dropped or added;
- interlaced frames deinterlaced one to one, so 1080i50 gives 25 frames per second.

Burnt into the picture are the **timecode** from 00:00:00:00 and the **frame number**. The
window's own timecode must always match them: that is how frame accuracy is checked. At 29.97 fps
both count 30 frames per second without drop frame.

Each proxy has a keyframe every second, at most 720 lines, about 2.5 Mbit/s and stereo audio. That
is about 1 GB per hour of video. The audio comes from the first track with two or more channels,
otherwise the first two mono tracks become left and right.

The bucket deletes proxies after **30 days**, and the next view makes them again.

### Who may do what

- **The window's links** are signed with an HMAC key belonging to the service account
  `video-proxy-reader`, which may only read the bucket. So the people who use the window need no
  access to the bucket.
- **The key's secret** is kept in the Script Properties. It is never in code, in the repo, in the
  sheet or in a chat.
- **Starting the job** is done by the person who opens a clip that has no proxy yet. They need the
  role "Cloud Run Jobs Executor With Overrides" on the job, as for the probe job.

## One-time setup

All in the Cloud project of the DMC and probe jobs (DMC_GCP_PROJECT), in the commands below
`PROJECT`. Choose a bucket name, e.g. `PROJECT-video-proxies`, below `BUCKET`.

1. **The bucket**: private, in Stockholm's region, and emptied of proxies older than 30 days:

   ```sh
   gcloud storage buckets create gs://BUCKET --project PROJECT --location europe-north1 \
     --uniform-bucket-level-access --public-access-prevention
   gcloud storage buckets update gs://BUCKET --lifecycle-file services/video-proxy/lifecycle.json
   ```

2. **The job's service account**: create it, and let it write to the bucket.

   ```sh
   gcloud iam service-accounts create video-proxy --display-name "Video proxy" --project PROJECT
   gcloud storage buckets add-iam-policy-binding gs://BUCKET \
     --member serviceAccount:video-proxy@PROJECT.iam.gserviceaccount.com --role roles/storage.objectAdmin
   ```

   In Drive, share **the Video folder** (VIDEO_FOLDER_ID) and **Inbox/Video** with
   `video-proxy@PROJECT.iam.gserviceaccount.com` as **Viewer**.

3. **The account the links are signed with, and its key.** Let it read the bucket, and nothing else:

   ```sh
   gcloud iam service-accounts create video-proxy-reader --display-name "Video proxy links" --project PROJECT
   gcloud storage buckets add-iam-policy-binding gs://BUCKET \
     --member serviceAccount:video-proxy-reader@PROJECT.iam.gserviceaccount.com --role roles/storage.objectViewer
   gcloud storage hmac create video-proxy-reader@PROJECT.iam.gserviceaccount.com --project PROJECT
   ```

   The last command prints an **accessId** and a **secret**. The secret is shown only this once.
   In the Asset Manager, open Extensions → Apps Script → Project Settings → Script Properties and
   add:
   - `PROXY_KEY_ID`: the accessId
   - `PROXY_KEY_SECRET`: the secret
   - `PROXY_BUCKET`: BUCKET, without `gs://`

   Paste the secret only there, nowhere else.

4. **Deploy the job:**

   ```sh
   cp services/video-proxy/job.env.example services/video-proxy/job.env
   # fill in GCP_PROJECT and BUCKET (job.env is not in git)
   scripts/deploy-video-proxy.sh
   ```

5. **Who may start it.** Everyone who views clips needs the role on the job, best given through a
   Google group:

   ```sh
   gcloud run jobs add-iam-policy-binding video-proxy --region europe-north1 --project PROJECT \
     --member group:GROUP@sesport.tv --role roles/run.jobsExecutorWithOverrides
   ```

6. **Deploy the Asset Manager** (`scripts/push.sh video-assets`) and run `runPostDeployTests`. The checks
   **Video proxy: Cloud Run job** and **Video proxy: signing key** should pass.

### Changing the key

1. Create a new key (step 3).
2. Put its accessId and secret in the Script Properties.
3. Run the post-deploy tests.
4. Deactivate and delete the old key:

```sh
gcloud storage hmac update OLD_ACCESS_ID --deactivate --project PROJECT
gcloud storage hmac delete OLD_ACCESS_ID --project PROJECT
```

## When something goes wrong

| What you see | Why, and what to do |
|---|---|
| "Välj ett klipp från någon av videoflikarna." | The menu item was chosen outside Video Assets and Video Inbox, or not on a clip's row. |
| "Du får inte starta jobbet som gör förhandsvisningar …" | The person lacks the role in step 5. |
| "Nyckeln till förhandsvisningarna … stämmer inte" | PROXY_KEY_ID or PROXY_KEY_SECRET is wrong, or the key was deactivated: step 3. |
| "Nyckeln får inte läsa bucketen …" | `video-proxy-reader` lacks roles/storage.objectViewer on the bucket. |
| "Förhandsvisningen kunde inte göras: … 403 …" | The clip's folder is not shared with `video-proxy@…` (step 2). |
| It stays at "Startar förhandsvisningen…" | The job has not started or died at once. Look in Cloud Run → Jobs → video-proxy → Executions → Logs. After 5 minutes the window starts it again. |

## Cost

- **Making proxies:** a few minutes of Cloud Run (4 CPU) per hour of video, only the first time a
  clip is viewed in 30 days.
- **Storage:** about 1 GB per hour of video, for up to 30 days.
- **Watching:** the bucket's outgoing traffic, about 1 GB per hour watched.

At our volumes, this comes to a few kronor a month.
