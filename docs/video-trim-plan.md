# Plan: view and trim videos in the Asset Manager

Status: phases 1–3 built (docs/video-proxy.md), and from phase 4 the proxies made in advance. Since 2026-12-02 a trim saves a new clip ("…-TRIM.mov") next to the original instead of a new version, and there is no undo.
Decided along the way: only in Video Inbox; the original is kept as an older version until the clip
leaves the inbox (at most Drive's 30 days); leaving the inbox deletes its proxies and, for
production, its older versions. Each phase is deployed and
tested before the next starts.

## The idea

Open a video from the Asset Manager, watch it, set in and out points, see the new duration while
trimming, and only then save the trimmed clip.

## The main problem, and the answer: proxies

Chrome cannot play ProRes or MXF, and clips of several GB are too heavy for a dialog anyway. So
each video gets a **proxy**: a small H.264 MP4 made by ffmpeg in a Cloud Run job. The person trims
while watching the proxy; the cut is made on the original.

The proxy is made so that a point in the proxy is the same point in the original:

- **The same frames.** The same frame rate and the same number of frames as the original, with no
  frames dropped or added (`-fps_mode passthrough`). Interlaced video is deinterlaced to the same
  frame rate (1080i50 stays 25 frames per second).
- **The original's timecode burnt in** at the bottom of the picture, so you can always see which
  frame you are on, and check in Phase 1 that the player is frame-accurate.
- **Quick to seek.** A keyframe every 25 frames or so, so stepping and scrubbing stay fast.
- **Small.** About 720p at 2–3 Mbit/s with stereo AAC audio, so roughly 1 GB per hour of video.

## Where the proxies live, and how the dialog plays them

- **A Cloud Storage bucket** for the proxies (e.g. `sesport-video-proxies`), in the same Cloud
  project as the probe and DMC jobs. A lifecycle rule deletes proxies after 30 days, and a new one
  is made when needed.
- **The proxy's name** is the Drive file ID plus its last modified time, so a trimmed or replaced
  video gets a new proxy, and an old proxy is never shown for a new version.
- **Playback through a signed link.** The dialog gets a link that works for one hour. Signed links
  allow seeking (range requests), so the browser only fetches what it plays.
  - Apps Script makes the link itself (GCS "V4" signing with an HMAC key, which `Utilities` can
    compute). The key belongs to the proxy job's service account and may only read the bucket.
  - The key's secret is stored in Script Properties (like GEMINI_API_KEY) and entered by you, never
    in code, the repo or the sheet. If that is not acceptable, the alternative is a small Cloud Run
    service that streams the proxies. That is more to build and run, so I suggest the key.
- Drive itself is not used for playback: playing a Drive file in a dialog needs workarounds that
  Google has been removing.

## Phase 1: proxy and player (read-only)

What you get: **Video → Visa vald video** in the Asset Manager. Select a row in Video Assets (or
Video Inbox) and choose it.

1. **The proxy job** (`services/video-proxy`, built like `services/media-probe`):
   - reads the original straight from Drive, as the probe job does, but the whole file;
   - writes the proxy to the bucket;
   - on failure, writes the reason where the dialog can show it.

   Roughly: a 30-minute ProRes clip takes a few minutes on 4 CPUs.
2. **The menu item** (`apps/video-assets/src/player.js`):
   - looks up the selected row's file;
   - starts the job if there is no proxy yet;
   - opens a large dialog.

   Starting the job needs the same Cloud Run role as the probe job (the same group).
3. **The dialog** (`apps/video-assets/src/playerDialog.html`):
   - "Gör en förhandsvisning … (några minuter)" while the proxy is made, checking every 10 s;
   - then the player: play/pause, a scrub bar, the timecode (hh:mm:ss:ff), and frame by frame
     with ← and →, plus J/K/L if you want them. Frame stepping uses the browser's
     per-frame callback (`requestVideoFrameCallback`), so the timecode shown is the frame
     actually shown.
4. **Setup steps** (docs/video-proxy.md, written along the way):
   - the bucket and its lifecycle rule;
   - the service account and sharing the Video folders with it;
   - the HMAC key, and putting its secret in Script Properties;
   - deploying the job;
   - post-deploy checks for the job, the bucket and the key.
5. **User tests**:
   - a ProRes MOV, an MXF, an H.264 MP4 and an interlaced clip;
   - a long clip;
   - checking that the burnt-in timecode matches the dialog's timecode when stepping;
   - seeking near the end;
   - a colleague opening a video.

**What Phase 1 answers:** whether playback is good enough, and whether stepping is truly frame by
frame in Chrome. If it is not, we change the proxy (more keyframes, or every frame a keyframe)
before building trimming on top.

## Phase 2: in and out points, and the new duration (still nothing saved)

- **Sätt in** and **Sätt ut** buttons (keys I and O), shown as markers on the scrub bar, plus
  "Gå till in/ut" and "Spela in–ut".
- **A live readout** while the markers move: "Ny längd 0:29:12:05 (var 0:31:40:00), −2:27:20".
  It is computed in the browser, so there is no waiting.
- **Rule warnings at once**, using the validation profiles, e.g. "Max duration is 30:00 when
  using …".
- **A disabled "Spara…" button**, so the layout can be tried out before saving exists.

## Phase 3: saving the trim

- **"Spara…"** asks once, then starts a trim job: either a second mode of the proxy job, or
  its own job (`services/video-trim`).
- **How the clip is cut** depends on the codec:
  - **ProRes, and other formats where every frame stands alone:** cut without re-encoding. This is
    exact to the frame, lossless and quick.
  - **H.264 and H.265:** a cut without re-encoding can only start at a keyframe. To be exact to the
    frame, the clip is re-encoded with settings that pass our profiles. If you prefer, it can be
    cut without re-encoding and marked as "± up to 1 s".
- **Audio** is cut at the same points, with all tracks kept.
- **Writing back.** The trimmed file is uploaded as a **new version of the same Drive file**:
  - The file ID stays the same, and so do its links and its row.
  - Drive keeps the old version, and it can be restored (Manage versions) for 30 days. If you want
    the old version kept for longer, it can be kept forever, which then counts against storage.
- **After saving:**
  - the file is probed again, so its stored values (sesport.duration, …) are updated;
  - an inbox video is validated again, and Video Assets shows the new duration at the next Lista
    videor;
  - a new proxy is made for the new version.
- **Safety:**
  - a video that is on its way to DMC, or already sent, cannot be trimmed, or the dialog warns
    first (your choice);
  - two people cannot trim the same video at once.

## Phase 4: polish (each part optional)

- **Proxies made at probe time** for new inbox videos, so they are ready when opened.
- **Opening straight from the Action column ("Visa / trimma").** This needs care: the Action
  column runs as the trigger's owner, and a dialog cannot be opened for someone else from there.
  That is why Phase 1 uses a menu item on the selected row.
- **An audio waveform** under the scrub bar, to find the cut by sound.
- **Thumbnails along the scrub bar.**

## Cost

- Proxies: a few minutes of Cloud Run per hour of video, and about 1 GB of storage per hour of
  video for up to 30 days. Under a few kronor a month at our volumes.
- Playback: the bandwidth leaving the bucket, about 1 GB per hour watched.
- Trims: seconds of Cloud Run for ProRes; for H.264 and H.265, the clip's length or less.

## Decisions still open (from the first discussion)

1. **Which videos:** Video Inbox, Video Assets, or both? Phase 1 works on both, since it only
   reads.
2. **The original:** a new version of the same file, as above? And what happens with clips sent
   to DMC?
3. **H.264 and H.265:** re-encode to be exact to the frame, or cut at keyframes?
4. **Proxies:** made in advance (Phase 4) or only on demand?
5. **Audio:** only listening, or a waveform too?
6. **The HMAC key in Script Properties** (Phase 1), or a small streaming service instead?
