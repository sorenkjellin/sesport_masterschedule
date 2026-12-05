# Plan: converting inbox clips to fit a profile

Status: phase 1 built (apps/video-assets/src/convert.js, services/video-proxy/src/convert.js);
phase 2's frame rate change built (by repeating frames); HDR and portrait clips still to do.

A clip in Video Inbox that no profile approves can be converted so that one does: a different
codec, container, size or audio layout, and later a different frame rate. It builds on the trim
(docs/video-trim-plan.md, docs/video-proxy.md): the same window, the same Cloud Run job, the same
way of saving: a **new clip** next to the original, which is left as it is.

## Decisions

- **The original is kept; the result is a new clip.** `Elitloppet.mov` gives
  `Elitloppet-TRANSCODE.mp4`, or `Elitloppet-TRIM-TRANSCODE.mp4` with in and out points
  (`-2`, `-3` … when the name is taken). It comes into Video Inbox as a new upload: listed, mailed
  about, probed and validated. Deleting what is no longer needed is left to the people using the
  inbox. (Decided 2026-12-02, replacing new versions of the same file with undo.)
- **No MXF out.** Nothing writes MXF any more: Drive cannot play it. MXF is still read (probed,
  trimmed, converted, sent to playout), but a trimmed or converted MXF becomes a .mov.
- **The target comes from the profile.** Video Profiles says what is *allowed* ("ProRes 422*",
  "8/10", Min/Max Mbit). The Asset Manager picks one concrete target per rule and shows it before
  anything starts. No new columns in Video Profiles.
- **The container follows the codec:** H.264 and H.265 → .mp4; ProRes and anything else → .mov.
  (Copied video keeps an .mp4; MXF → .mov.)
- **One pass.** In and out points set when converting are applied in the same job: the clip is
  encoded once.
- **Converting is a trim's sibling.** It uses the trim's job, status object and progress in the window.

## How a target is picked

For each profile, from the clip's probe results (stored on the file) and the profile's rules:

| Rule | What is picked |
|---|---|
| Codec | The clip's own codec if the profile allows it; else the first the job can write that the rule allows, in the order ProRes 422 HQ, ProRes 422, ProRes 422 LT, ProRes 4444, H.264 High, H.264 Main, H.265 Main, H.265 Main 10 (alpha prefers ProRes 4444). Also checked against Bit depth and Alpha. |
| Width, Height | The clip's size if allowed; else the allowed size with the same aspect ratio (a 3840×2160 clip to 1920×1080). Another aspect ratio: not offered. |
| Frame rate | The clip's if allowed; else the highest allowed rate at or above it (23.976 → 50 when 25 and 50 are allowed: smaller hitches than 25), else the highest below it. Whole frames are repeated (or dropped): see phase 2. Not for interlaced clips or targets. |
| Scan | Interlaced → progressive: deinterlaced at the same frame rate. Progressive → interlaced: flagged as interlaced (as PsF). TFF ↔ BFF: not offered. |
| Mbit | H.264/H.265: the clip's bitrate, moved into the profile's range (90 % of Max, 110 % of Min). ProRes: its bitrate follows from flavour, size and frame rate (Apple's figures); a flavour outside the range is skipped. |
| Audio | The clip's layout if allowed (copied when the container takes it). Else the first allowed of stereo, 2 × mono, 4 × mono, 8 × mono, mono, none. The stereo pair is the clip's first two channels (a mono clip on both sides); further tracks are silent. Audio is 48 kHz: 24-bit PCM in .mov, AAC in .mp4. |
| Duration | Unchanged (trim it in the same window). |

A profile the clip already meets is not offered. When the only change is the container (an MXF
already approved), "Byt till .mov" copies the streams: nothing is re-encoded.

### Too little to work with

An upgrade cannot add quality the clip does not have. The guard compares the clip's **bits per
pixel per frame**, weighed by codec efficiency (H.265 ×2, H.264 ×1, MPEG-2 ×0.5, ProRes/DNx ×0.25):

- below 0.05: refused ("Klippet är för hårt komprimerat för att bli …");
- 0.05–0.10: offered with a warning;
- an upscale (a smaller clip to a bigger size) is always warned about.

For a feel: a 1080p30 H.264 phone clip at 17 Mbit is 0.27 (fine); at 3 Mbit it is 0.05.
The limits are constants, tuned on real clips.

### Limits

- **Size.** The converted clip is written in the job's memory before it is uploaded, so it must be
  under about 24 GB. ProRes 422 HQ at 1080p50 is about 2.7 GB a minute, so roughly 9 minutes;
  ProRes 422 LT about 19 minutes; H.264 is no problem. Larger: refused, with the size. (Later, if
  needed: a Cloud Storage volume for the job.)
- **Time.** The job may run 3 hours. ProRes and H.264 at 1080p50 encode faster than real time on
  8 CPUs; the window shows an estimate before starting.
- **HDR** (phone clips in HLG or PQ): refused in phase 1 (the colours would be wrong); converted
  to SDR in phase 2.

## The window

In Inkorg → Visa och ändra valt klipp, next to Spara:

- **Transkodera och Spara…** (since 2026-12-05) converts to the clip's Intention only, so there is
  no list: it goes straight to a summary of what would change ("H.264 High → ProRes 422 HQ, .mp4 →
  .mov, ljud stereo → 8 × mono"), an estimate of size and time, and any warning, with Ok and
  Avbryt; or why it cannot ("Klippet godkänns redan.") with Stäng. It says when the in and out
  points are applied too. Before intentions it opened a list of every profile to pick from.
- Ok shows the progress as for a trim: "Transkoderar… n %", "Sparar…", "Gör en förhandsvisning…".
- Afterwards the window shows the original again, with **Visa det nya klippet**; the new clip
  reaches Video Inbox within a minute.

## Phases

1. **Container and codec** (this phase): MXF → MOV everywhere; ProRes, H.264 and H.265 out;
   scaling to the same aspect ratio; deinterlacing at the same frame rate; audio layouts; the
   quality guard; the window.
2. **Frame rate, and phone clips.**
   - **Frame rate: built.** Whole frames are repeated (ffmpeg's `fps` filter), or dropped when
     going down. Decided 2026-12-03 after comparing four methods on a supplier's 23.976 clip
     (Krantz2.mp4, a handheld stretch and the stretch with the most motion):
     - repeating frames: clean, the same length, a slight hitch now and then on pans. **Chosen.**
     - speeding 23.976 up to 25 and showing each frame twice: also clean, but 4.1 % shorter and
       the sound processed;
     - blending neighbouring frames: ghosting;
     - motion interpolation (`minterpolate`): far too slow to render.
   - A phone's variable frame rate becomes constant by the same filter.
   - In and out points are in the clip's own frames; the new clip has as many frames at the new
     rate as last as long (240 at 23.976 → 500 at 50), and its start timecode keeps its
     HH:MM:SS with the frames scaled.
   - Still to do: HDR → SDR (Rec. 709), and portrait clips (pillarboxed onto 16:9, or not
     offered); interlaced clips at another rate.
3. **Later, if wanted:** converting several clips at once from the sheet; a Cloud Storage volume
   for clips over 24 GB; loudness (EBU R128) if a profile asks for it.

## Tests (docs/user-tests/asset-manager.md)

Per phase, as for the trim: each kind of conversion on a real clip, its result probed and
approved and played in Drive; and for phase 1, one converted file sent through DMC.
