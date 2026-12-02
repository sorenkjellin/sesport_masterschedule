# Viewing and trimming videos in the inbox (Inkorg → Visa och trimma vald video)

Select a row in **Video Inbox** and choose **Inkorg → Visa och trimma vald video**. A window plays
the clip frame by frame, with its timecode, frame number and length. Set in and out points to see
the new length, and **Spara trim** to cut the clip. **Ångra trim** puts it back as it was, while the
clip is in the inbox. These are phases 1–3 of view-and-trim (docs/video-trim-plan.md).

**Only in the inbox.** Clips are trimmed before they go to production. Video Assets has no player:
Drive's own player is enough there.
- **Every video in Video Inbox gets its proxy in advance**, so it is ready when opened. Making the
  proxy of a one-hour ProRes clip can take as long as the clip itself (Drive gives the job about
  60 MB/s).
- **Ready to trim** (column Q) says how far it has come, as Probe status does for the probe:
  - "Waiting to start job..." when the Asset Manager has started the job;
  - "Working on it..." once the job is at it, and also while the clip is being trimmed;
  - "Yes" when the proxy is there;
  - "Error: …" when it failed.

  Like Probe status, the column stays with its video when the tab is rebuilt. Every video whose
  cell is empty gets its proxy when the tab is rebuilt (the watcher, or Inkorg → Uppdatera
  inkorgarna), so **clearing the cell tries again**.
- **When a video leaves the inbox** (the Action column), its proxies are deleted from the bucket.
  When it goes to production, its **older versions in Drive are deleted** too, together with the
  trim's properties. So production gets one version, and a trim can no longer be undone. A video
  deleted from the inbox keeps its versions in the trash.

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

## Saving the trim

**Spara trim…** asks first. It shows the part kept and its length, and warns when the new length
passes no profile.

Then the window shows how far the job has come ("Trimmar klippet… 40 %", "Sparar det trimmade
klippet i Drive…", "Gör en förhandsvisning…"), and finally the trimmed clip, with a line saying it is
trimmed.

**What happens to the file**
- The trimmed clip is uploaded as a **new version of the same Drive file**. Its ID, name, folder,
  links and row stay the same.
- **The original stays as the older version** (Drive's Manage versions) until the clip is moved
  to production, or at most 30 days, when Drive deletes it.
- The file remembers its trim, as Drive properties:
  - `sesport.trimmedFrom`: the older version's revision;
  - `sesport.trimmedAt`, `sesport.trimmedBy` and `sesport.trim` (the frames kept).
- Afterwards the clip is probed again into its Video Inbox row, so its results match the new clip,
  and validated again.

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
  writes MXF (Drive cannot play it): a trimmed MXF becomes a .mov, and the file is renamed
  (`clip.mxf` → `clip.mov`; undo puts the name back). The start timecode moves with the in point.
- **At most 24 GB.** The trimmed clip is held in the job's memory before it is uploaded, so the
  window refuses a trim whose result would be larger than that.

**Safety**
- Nothing is changed if the clip was changed since the window was opened, or while it was being
  trimmed.
- A clip cannot be trimmed twice at once. Someone who opens it during a trim sees the trim's
  progress.

## Undoing a trim

**Ångra trim…** appears on a trimmed clip. It asks first, then puts the version before the last
trim back as the newest version. The trimmed one stays as an older version. Once Drive has deleted
the original (after 30 days), the window says so; once the clip has left the inbox, there is
nothing to undo. Undo goes back one trim: after two
trims, it brings back the clip as it was after the first.

## Converting a clip to fit a profile

**Konvertera…** lists the profiles in Video Profiles. For each one it either says what the clip
would become, or why it cannot (docs/video-convert-plan.md has the details):

- **What can change:**
  - the codec (ProRes 422 HQ, 422, 422 LT, 4444, H.264 High or Main, H.265 Main or Main 10, picked from
    the profile's Codec rule, its bit depth and Mbit);
  - the container (ProRes → .mov; H.264 and H.265 stay .mp4 when the clip is one; MXF → .mov);
  - the size (only to the same aspect ratio);
  - interlaced → progressive, or progressive flagged as interlaced;
  - the audio layout: the clip's first two channels become the stereo pair, the rest silent.
- **What cannot yet:** the frame rate (30 → 50 is next), HDR and portrait clips. Such profiles
  say so in the list.
- **The quality guard:** a clip too compressed to be worth upgrading is refused, and a meagre one
  is warned about.
- **The picture is copied when it can be.** When only the audio or container changes, the video
  is not re-encoded. **Byt till .mov** (on an MXF) only rewraps it.
- **In and out points apply too:** the clip is trimmed and converted in one go.
- **Saving and undoing work as for a trim:** a new version of the same file, renamed when the
  container changes, then probed and validated again. **Ångra konvertering…** puts the original
  back, name and all.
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
  or undoes a trim. They need the role "Cloud Run Jobs Executor With Overrides" on the job, as for
  the probe job.
- **The job's own account**, `video-proxy`, reads the clips, uploads trimmed versions and writes to
  the bucket. It is the only one that changes files.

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
   `video-proxy@PROJECT.iam.gserviceaccount.com` as **Editor** (Contributor in a shared drive),
   so that trims can upload new versions. Share **the Asset Manager spreadsheet** with it as
   **Editor** too: the job writes Ready to trim.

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
