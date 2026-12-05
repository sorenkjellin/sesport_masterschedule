# Viewing and editing clips in the inbox (Inkorg → Visa och ändra valt klipp)

Select a row in **Video Inbox** and choose **Inkorg → Visa och ändra valt klipp**. A window plays
the clip frame by frame, with its timecode, frame number and length. Set in and out points to see
the new length. **Spara** and **Transkodera och Spara…** save a **new clip** next to the original, which
is left as it is. These are phases 1–3 of view-and-trim (docs/video-trim-plan.md).

**Only a clip with an Intention** that is a profile (docs/video-validation.md): the window trims and
converts for that profile. Without one it does not open, and says "Du kan inte ändra ett klipp som
inte har en Intention". A new clip from Spara or Transkodera och Spara gets the original's intention
and, for a clip delivered through the ingest API, its delivery metadata (supplier, title, sport,
league, editor, rights) and the supplier's description, followed by what was done to it.

**Only in the inbox.** Clips are trimmed before they go to production. Video Assets has no player:
Drive's own player is enough there.
- **Every video in Video Inbox gets its proxy in advance**, so it is ready when opened. Making the
  proxy of a one-hour ProRes clip can take as long as the clip itself (Drive gives the job about
  60 MB/s).
- **Ready for edit** (column R) says how far it has come, as Probe status does for the probe:
  - "Waiting to start job..." when the Asset Manager has started the job;
  - "Working on it..." once the job is at it;
  - "Yes" when the proxy is there;
  - "Error: …" when it failed.

  Like Probe status, the column stays with its video when the tab is rebuilt. Every video whose
  cell is empty gets its proxy when the tab is rebuilt (the watcher, or Inkorg → Uppdatera
  inkorgarna), so **clearing the cell tries again**.
- **When a video leaves the inbox** (the Action column), its proxies are deleted from the bucket.

## Setting in and out points

The second row of buttons marks the part of the clip to keep.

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

## Spara: the part between the points as a new clip

**Spara…** asks first. It shows the part kept, its length and the new clip's name, and warns
when the new length passes no profile.

Then the window shows how far the job has come ("Klipper ut delen… 40 %", "Sparar det nya klippet i
Drive…", "Gör en förhandsvisning…"). The window can be closed meanwhile: the job goes on. When it is
done, the window shows the original again, with **Visa det nya klippet**.

**What happens**
- **The original is left as it is.** The trimmed clip is a **new file** in the same folder, named
  after it: `Elitloppet.mov` → `Elitloppet-TRIM.mov`. A conversion adds `-TRANSCODE`, both
  `-TRIM-TRANSCODE`, and the extension follows the container (`Elitloppet-TRIM-TRANSCODE.mp4`).
  When the folder has that name already, `-2`, `-3` … is added.
- **The new clip is an upload like any other.** The watcher lists it in Video Inbox within a minute,
  mails about it and probes it, and it is validated. Its proxy is made by the job, so it opens at once.
- **Whoever started it gets a mail** ("Nytt klipp klart: …", with links to Video Inbox and the clip)
  once it is done, or one saying why it failed, so nobody has to wait for it. The watcher sends it
  (within a minute), as the account that runs the watcher; the jobs being waited for are kept in the
  Script Property NEW_CLIP_JOBS. The usual new-asset mail goes to WATCH_RECIPIENTS as well.
- Its Drive description says where it came from: "Elitloppet.mov, trimmad till bild 20–69, av …".
- **Deleting what is no longer needed** (the original, or a cut that was not right) is up to the
  people using the inbox: Delete in the Action column.

**How it is cut**
- **ProRes and other formats where every frame stands alone** (DNxHD/HR, …) are cut without
  re-encoding. That is exact to the frame and lossless: the frames are the original's, byte for
  byte.
- **H.264 and H.265 are re-encoded**, since a cut without it could only start at a keyframe. They get
  the original's profile, pixel format, bitrate and field order, and the frames are exactly the ones
  picked.
- **PCM audio** (as in ProRes clips) is written again, exact to the sample and lossless. Other audio
  is copied, exact to about 20 ms.
- **The container stays the same, except MXF.** Only .mov, .mp4 and .mxf can be trimmed. Nothing
  writes MXF (Drive cannot play it): a trimmed MXF becomes a .mov. The start timecode moves with
  the in point.
- **At most 24 GB.** The new clip is held in the job's memory before it is uploaded, so the window
  refuses a trim whose result would be larger than that.

**Safety**
- Nothing is saved if the clip was changed since the window was opened.
- Only one new clip at a time is made from a clip. Someone who opens it meanwhile sees the job's
  progress.

## Transkodera och Spara: a new clip that fits its intention

**Transkodera och Spara…** converts to the profile of the clip's Intention; there is nothing to
choose. What it would do is worked out while the clip is shown, so the button goes straight to a
summary: what the clip becomes, what changes, the size and time, and any warning, with **Ok** and
**Avbryt**. When there is nothing to do, or it cannot be done, the summary says why ("Klippet
godkänns redan.") with only **Stäng** (docs/video-convert-plan.md has the details):

- **What can change:**
  - the codec (ProRes 422 HQ, 422, 422 LT, 4444, H.264 High or Main, H.265 Main or Main 10, picked from
    the profile's Codec rule, its bit depth and Mbit);
  - the container (H.264 and H.265 → .mp4; ProRes → .mov; MXF → .mov);
  - the size (only to the same aspect ratio);
  - interlaced → progressive, or progressive flagged as interlaced;
  - the audio layout: the clip's first two channels become the stereo pair, the rest silent;
  - the frame rate (23.976 or 29.97 → 50, say), by repeating whole frames: the same length, no
    artefacts, a slight hitch now and then on pans. Progressive clips only.
- **What cannot yet:** HDR and portrait clips, and interlaced clips at another frame rate. The
  summary says so.
- **The quality guard:** a clip too compressed to be worth upgrading is refused, and a meagre one
  is warned about.
- **The picture is copied when it can be.** When only the audio or container changes, the video
  is not re-encoded. **Byt till .mov** (on an MXF) only rewraps it.
- **In and out points apply too:** the clip is trimmed and converted in one go.
- **Saving works as for a trim:** a new clip next to the original (`…-TRANSCODE.mp4`, or
  `…-TRIM-TRANSCODE.mov` with in and out points), which comes into Video Inbox as a new upload.
- **Size and time:** the list shows an estimate. Over 24 GB, or over 150 minutes of work, it is
  refused: trim the clip, or pick a profile with a lower bitrate.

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

The bucket deletes proxies after **30 days**, and the next view makes them again. A video's proxies
are also deleted when it leaves the inbox. That is done as the owner of the Action column's edit
trigger, who must be allowed to delete objects in the bucket; the project's owner is.

### Who may do what

- **The window's links** are signed with an HMAC key belonging to the service account
  `video-proxy-reader`, which may only read the bucket. So the people who use the window need no
  access to the bucket.
- **The key's secret** is kept in the Script Properties. It is never in code, in the repo, in the
  sheet or in a chat.
- **Starting the job** is done by the person who opens a clip that has no proxy yet, or who saves
  a trim or conversion. They need the role "Cloud Run Jobs Executor With Overrides" on the job, as for
  the probe job.
- **The job's own account**, `video-proxy`, reads the clips, saves the new clips next to them and
  writes to the bucket. It never changes an existing clip.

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

   In Drive, share **the Video folder** (VIDEO_FOLDER_ID), **Inbox/Video** and **the Images
   folder** (IMAGES_FOLDER_ID) with `video-proxy@PROJECT.iam.gserviceaccount.com` as **Editor**
   (Contributor in a shared drive), so that it can save new clips in the inbox and overwrite
   normalised images. Share **the Asset Manager spreadsheet** with it as
   **Editor** too: the job writes Ready for edit.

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
   # fill in GCP_PROJECT, BUCKET and SPREADSHEET_ID (job.env is not in git)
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

## Bilder → Normalisera bilder

The same job, in MODE images (services/video-proxy/src/images.js), scales every image in the
Images folder and its subfolders to what the graphics use: landscape to exactly 1920 × 1080,
portrait to exactly 720 × 1080, stretched if it has another shape. Square images, images already
that size, rotated phone photos and formats other than PNG and JPEG are left alone. Each image is
overwritten in place (same file, name and format) and its earlier versions are deleted, so the
original cannot be restored. The Asset Manager asks first, listing what will change; the watcher
mails the person who started it when it is done and rebuilds Image Assets. Elmo gets the new
images when the master schedule's Lista bilder and Ladda upp run.

## When something goes wrong

| What you see | Why, and what to do |
|---|---|
| "Välj ett klipp i fliken Video Inbox." | The menu item was chosen outside Video Inbox, or not on a clip's row. |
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
