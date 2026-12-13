# User tests: Asset Manager

Tests a person does in the seSPORT AssetManager spreadsheet, beyond the unit tests and
`runPostDeployTests`. Tick a test when it has passed; untick it when a change affects it. Tests
marked 👥 need a colleague, ⏸ were postponed until material or people are available.

Suggested order: 4, 5, 16, 17 first (they cover the most with the least material), then 25 when
DMC is staffed.

## New-asset mail and the inbox tabs

- [ ] **4. An image in Inbox/Images.** Upload one. *Expect within a minute:* a mail starting
      "This is an automated message from the seSPORT Asset Manager", with a link to Image Inbox,
      which lists the image.
- [ ] **5. A video in Inbox/Video.** Upload one. *Expect:* the mail links to Video Inbox ("probing
      1 video…"); the row goes Queued → Probed, and is validated within a minute (or at once with
      Inkorg → Validera videor).
- [x] **90. Validated as soon as it is probed.** Upload a video with an Intention (or deliver one
      through the ingest API). *Expect:* within seconds of Probe status turning "Probed …", the row
      is validated and Action has its dropdown, without waiting for the watcher. The probe job's log
      says "Asked the Asset Manager to validate: validated".
- [ ] **6. Not a video.** Drop a .txt into Inbox/Video. *Expect:* Probe status "Not a video", and
      only Delete in Action.

## Probing formats not yet seen live

- [ ] ⏸ **7. Interlaced ProRes,** ideally in MXF. *Expect:* Scan "Interlaced TFF" or "Interlaced
      BFF", not Progressive.
- [ ] ⏸ **8. ProRes 4444 with alpha.** *Expect:* Codec "ProRes 4444", Alpha "Yes", Bit depth 12.
- [ ] ⏸ **9. H.265 .mp4.** *Expect:* Codec "H.265 Main" or "H.265 Main 10", Scan "Progressive".
- [ ] ⏸ **10. Interlaced H.264.** *Expect:* "Interlaced TFF/BFF", or "… (measured)" when the file
      does not say.
- [ ] **11. A large file** (several GB). *Expect:* probed within seconds (only parts are read).

## Validation

Each clip is validated against the profile of its Intention (column D) only (since 2026-12-05).

- [x] **79. The new layout.** After the deploy, Inkorg → Uppdatera inkorgarna. *Expect:* Video
      Inbox has Intention (D) before Action (E); Size is F, the probe G–Q, Ready for edit R, and
      nothing right of R (the old Supplier … Description columns are gone, with their colours).
- [x] **80. No intention.** A clip uploaded by hand. *Expect:* Intention light red with the note
      "Missing valid intention"; Action offers only Delete.
- [x] **81. Choose an intention.** Pick one from the Intention dropdown (the Video Profiles'
      names). *Expect:* within seconds, the clip is validated against that profile: "Approved for:
      <intention>" on its name and the Video subfolders and Delete in Action, or the failing cells
      marked. Inkorg → Uppdatera inkorgarna keeps the choice.
- [ ] **82. Another value.** Type a name that is no profile. *Expect:* kept, with Sheets' warning
      triangle; Intention red, "Missing valid intention", Delete only. Emptying the cell does the
      same.
- [ ] **12. One clip per profile.** Give each clip the intention it meets. *Expect:* "Approved for:
      <intention>" on each.
- [ ] **13. A rule broken** (e.g. 25 fps). *Expect:* the row grey, Frame rate light red, note
      "Frame rate should be 50".
- [ ] **14. Too long, or the wrong bitrate, for its intention.** *Expect:* notes such as "Max
      duration is 2:00:00" or "Max Mbit is 40".
- [ ] **83. The same clip, two intentions.** A clip that meets one profile but not another (e.g.
      60 s of ProRes 422: too long for Graphics, fine for Promos). *Expect:* switching its
      intention switches the verdict.
- [ ] **15. Edit a profile** (e.g. Max Mbit). *Expect:* the videos are validated again at once.
- [ ] **84. A delivered clip's metadata.** Hover over the name of a clip delivered through the
      ingest API. *Expect:* "Approved for: …" (when approved), an empty line, then Supplier, Title,
      Sport, League, Rights, Editor and Description, a line each; empty ones left out.

## The Action column

- [ ] **91. The Delivery Log.** Move or delete a clip delivered through the ingest API. *Expect:* a
      row in the Delivery Log tab: the time, the delivery's id, the file, its name, original (or
      copy, for a trimmed or converted one), accepted or rejected, the folder, and you. A clip
      uploaded by hand gets no row.

- [ ] **16. Move an approved video.** *Expect:* "Moving …" at once; the row goes; the clip shows
      in Video Assets with a black Path and its duration; its values are stored on the file.
- [ ] **17. Delete a failed clip.** *Expect:* the row goes; the file is in the shared drive's
      trash and can be restored.
- [ ] **18. Same name, other content.** Approve and move a different clip with the name of one
      already in production. *Expect:* it arrives as "name-001.mov".
- [ ] **19. Re-upload.** Move an identical copy of a clip already in production. *Expect:* "…
      fanns redan … med samma innehåll"; the inbox copy is in the trash, production untouched.
- [ ] **20. An image to Genre, Series or Episodes.** *Expect:* moved; in the master schedule,
      Bilder → Lista bilder lists it.
- [ ] **21. A new subfolder** under Video or Images. *Expect:* in the dropdowns after the next
      rebuild.

## Stored values and analysis

- [ ] **92. Video Assets' new columns.** Video → Lista videor i Google Drive. *Expect:* Size and
      Duration as before; Intention, Supplier, Title, Sport, League, Rights, Editor and Description in
      I–P (empty for clips uploaded by hand, Intention filled in for those moved since 2026-12-05); a
      note on each probed clip's name with Duration, Frame rate, Width … and Probed, a line each.

- [x] **93. A description of several lines in Video Assets.** Move a delivered clip whose Description
      has line breaks (e.g. a trimmed copy: the supplier's text, a blank line, what was done) to
      production, then Video → Lista videor. *Expect:* Description (P) shows only its first line and
      the row keeps its height; the cell's note holds the whole description. A one-line description
      has no note.

- [x] **94. Path shows the folder only.** Video → Lista videor i Google Drive, and Bilder → Lista bilder i
      Google Drive. *Expect:* Path in Video Assets and Image Assets is the folder without the file name,
      starting with "/": "/" for a file directly in the Video (or Images) folder, "/Editorial" for one
      in a subfolder. Rows are still grouped by folder.

- [x] **95. Title and Rights kept short in Video Assets.** Video → Lista videor i Google Drive with a
      delivered clip in production whose title is longer than 15 characters. *Expect:* Title (K)
      shows its first 15 characters and "...", with the whole title as the cell's note (a title of 15
      or fewer has no note); Rights (N) shows only the dates ("2026-12-13 – 2027-06-30"), with the
      whole rights (territories · platforms · dates) as the note.

- [ ] **22. A clip put straight into a production folder,** then Video → Lista videor. *Expect:*
      its Path dark grey.
- [ ] **23. Video → Analysera videor utan metadata,** with Video Assets open. *Expect:* the grey
      rows turn black one by one; the next Lista videor shows their durations (MXF too).
- [ ] **24. Summing durations.** `=SUM(…)` over Duration, formatted `[h]:mm:ss`. *Expect:* the
      right total, also past 24 hours.

## Playout (DMC)

- [ ] ⏸ **25. A test send from the Asset Manager** (when DMC is staffed). In Video Assets, choose
      Send to Playout in a small clip's Action column. *Expect:* "Sending … to playout…" at once,
      then Recipient status Playout: Köad → Playout: Skickar … → Playout: Skickad. If it stays at Köad, note the time and check the
      job's logs.
- [ ] ⏸ **25d. A name with å, ä or ö** (when DMC is staffed). Send to Playout a clip named e.g.
      "Målgörare Älvsjö.mp4". *Expect:* the message says it is sent as "Maalgoerare Aelvsjoe.mp4";
      DMC receives it under that name, and the clip keeps its name in Drive.
- [ ] **25b. Send a clip that is already on its way.** *Expect:* nothing is sent, and a message
      says it is on its way.
- [ ] **25c. Delete from Video Assets.** Choose Delete for a clip you can spare. *Expect:* the row
      goes, and the file is in the shared drive's trash (restorable for 30 days).
- [ ] ⏸ **26. The old test file.** Ask DMC to delete "TEST ONLY - FAKE COMMERCIAL - TEST.mp4".

## Inkorg → Visa och ändra valt klipp

Set it up first (docs/video-proxy.md). After the deploy that renamed things (2026-12-02), choose
Inkorg → Uppdatera inkorgarna once: column Q becomes "Ready for edit".

- [ ] **29b. The new names.** *Expect:* the menu says "Visa och ändra valt klipp", column Q "Ready for
      edit" (with Yes where the clips had it), and the window's buttons "Spara…" then "Transkodera
      och Spara…".

- [ ] **30. Outside Video Inbox** (Video Assets too), or on the header row. *Expect:* "Välj ett
      klipp i fliken Video Inbox."
- [x] **31. A clip seen for the first time.** *Expect:* "Startar förhandsvisningen…", then "Gör en
      förhandsvisning av klippet… n %", then the clip plays. Note how long it took and how long the clip is.
- [x] **32. The same clip again.** *Expect:* it plays within seconds.
- [x] **33. Frame by frame.** Step with ← and → in a few places, also near the end. *Expect:* the
      window's timecode and frame number always match the ones burnt into the picture, and every
      step moves exactly one frame.
- [x] **34. Scrubbing and jumping.** Drag the bar; Shift+←/→, Home, End. *Expect:* quick, and the
      timecodes still match.
- [ ] **35. Formats:** a ProRes MOV, an MXF, an H.264 MP4, an interlaced clip, and one at 29.97 or
      50 fps. *Expect:* all play; the length matches Duration in the sheet; the information line
      names the right codec, size and frame rate.
- [ ] **36. Sound.** *Expect:* sound plays (from 8 × mono clips too: tracks 1 and 2), and M turns it
      off and on.
- [ ] **37. A new version** of a clip (Drive: Manage versions). *Expect:* a new proxy is made, and it
      shows the new content.
- [ ] **38. Left open for more than an hour,** then played or stepped. *Expect:* it goes on, on the
      same frame.
- [ ] 👥 **39. A colleague views a clip.** *Expect:* it works; if not, the message says which role
      they need.

### In and out points (nothing is saved yet)

- [x] **40. Sätt in and Sätt ut** (I and O) on a few frames. *Expect:* the kept part is marked on the
      bar; In and Ut show the frames' timecodes; "Ny längd" is Ut − In + 1 frame, and the difference
      beside it.
- [x] **41. In after out, or out before in.** *Expect:* the other point moves to the clip's end or
      start.
- [x] **42. ⏮ and ⏭ with points set.** *Expect:* they go to the in and out points; pressed again
      there, to the clip's first and last frame. Stepping and scrubbing still reach before the in
      point and after the out point.
- [x] **42b. Play with an out point.** Play from before it. *Expect:* it stops on the out point. Press
      play again there, or from after it. *Expect:* it plays on to the end, or until stopped.
- [x] **42c. Rensa** (X). *Expect:* both points go, and ⏮ ⏭ go to the clip's start and end again.
- [ ] **43. The profiles.** Trim a clip below and above a profile's Max duration. *Expect:* green
      "Längden … godkänns för: …" while it fits, red "För lång …" naming the longest allowed when it
      does not; the untrimmed clip agrees with the sheet's validation.

### Spara: a new clip

The original is never changed: each save makes a new clip next to it ("…-TRIM.mov").

- [ ] **44. Spara… without points.** *Expect:* greyed out; with an in or out point set, it
      can be clicked.
- [ ] **45. Trim a ProRes clip.** *Expect:*
      - a question naming the part kept, its length and the new name ("…-TRIM.mov"), then
        "Originalklippet lämnas orört och ett nytt klipp, ungefär … kommer att läggas till. Det kommer
        att ta … och du får ett mail när det är klart …" (note the estimate and the real time);
      - then "Klipper ut delen…", "Sparar det nya klippet…", "Gör en förhandsvisning…";
      - then the original again, with "Sparat som …-TRIM.mov" and **Visa det nya klippet**.
- [ ] **46. Visa det nya klippet.** *Expect:* it plays at once; its first frame is the old in point
      (the burnt-in timecode restarts at 00:00:00:00, and the picture matches); its name is on the
      information line.
- [ ] **47. In the inbox.** *Expect:* within a minute the new clip has its own Video Inbox row, the
      new-asset mail names it, it is probed (with the new Duration) and validated, and Ready to
      trim says Yes. The original's row is as before. In Drive, the new clip's description says
      where it came from.
- [ ] **48. Trim an H.264 MP4.** *Expect:* the same ("…-TRIM.mp4"), and it plays in Drive.
- [ ] **50. The same cut twice.** *Expect:* the second is "…-TRIM-2.mov".
- [ ] **51. Changed meanwhile.** Open a clip, upload a new version of it in Drive, then Spara.
      *Expect:* "Klippet har ändrats sedan fönstret öppnades", and no new clip.
- [ ] **52. Close the window during a trim.** *Expect:* the new clip still arrives in Video Inbox;
      opening the original meanwhile shows the job's progress.
- [ ] **52b. The mail to whoever started it.** *Expect:* within a minute of the job finishing, a mail
      "Nytt klipp klart: …-TRIM.mov" to you, with working links to Video Inbox and the clip. A job
      that fails (e.g. an HDR clip to an H.264 profile) gives "Det nya klippet blev inte klart: …"
      with the reason.
- [ ] 👥 **53. A colleague saves a new clip.** *Expect:* it works; the new clip's description names
      them, and they (not you) get the "Nytt klipp klart" mail.

### Proxies in advance, and leaving the inbox

- [ ] **54. A new video in Inbox/Video.** *Expect:* Ready for edit says "Waiting to start job...",
      then "Working on it...", then "Yes"; once it says Yes, the window opens it at once.
- [ ] **54b. Videos already in the inbox.** Inkorg → Uppdatera inkorgarna. *Expect:* each gets "Yes"
      (proxy there) or starts as above. Clear one cell and refresh: it is looked at again.
- [ ] **55. Move a clip to production.** *Expect:* it no longer has a proxy (the bucket's
      `proxies/<its ID>-…` are gone).
- [ ] **56. Delete a clip from the inbox.** *Expect:* its proxies are gone; the file is in the trash.

### Transkodera och Spara… (phase 1: codec, container, size, audio)

Use clips you can spare, and at least one profile the clip fails only on codec or audio. Since
2026-12-05 it converts to the clip's Intention only (tests 85–88); 57 tested the list before that.

- [x] **85. No intention.** Select a clip without an Intention (or with one that is no profile) and
      choose Inkorg → Visa och ändra valt klipp. *Expect:* no window; a message "Du kan inte ändra
      ett klipp som inte har en Intention".
- [x] **86. The length verdict.** Open a clip its intention does not approve, whatever the length
      (e.g. the wrong frame rate). *Expect:* under the controls "Klippet uppfyller inte
      Intentionens krav".
- [x] **87. Straight to the summary.** Transkodera och Spara…. *Expect:* no "Hämtar profilerna…" and
      no list: at once "Transkodera för <intention>?" with what changes, the size and time, the
      warnings, and the buttons Avbryt and Ok. Ok starts it; the new clip has the same Intention in
      Video Inbox.
- [x] **89. A delivered clip, trimmed.** Spara a part of a clip delivered through the ingest API.
      *Expect:* the new clip's row has the same Intention, and the note on its name the same
      Supplier, Title, Sport, League, Rights and Editor; its Description is the supplier's, then
      what was done ("…, trimmad till bild …").
- [x] **88. Nothing to do.** Transkodera och Spara… on a clip its intention already approves.
      *Expect:* "Klippet godkänns redan." with only Stäng.

- [x] **57. The list.** Open a clip no profile approves, and Transkodera och Spara…. *Expect:* every profile,
      the possible ones first, each with what changes, a size and a time; the rest with a reason
      (e.g. "Bildfrekvensen 30 kan inte ändras än"); a profile that approves it: "Godkänns redan".
- [ ] **58. H.264 .mp4 → a ProRes profile.** *Expect:* "Transkoderar… n %", "Sparar…", then
      the original again with "Sparat som …-TRANSCODE.mov"; within a minute the new clip in Video
      Inbox, probed and "Approved for:" that profile. Note the estimated and the real time.
- [ ] **59. ProRes .mov → an H.264 profile.** *Expect:* "…-TRANSCODE.mp4", which plays in Drive.
      Close the window while it converts: the new clip still arrives.
- [ ] **61. Audio only** (a ProRes clip with stereo, to a profile wanting 8 × mono). *Expect:*
      ProRes unchanged ("…, .mov" without "→"), 8 mono tracks: 1 and 2 the stereo pair, the rest
      silent.
- [ ] **62. An MXF.** Byt till .mov. *Expect:* quick (no re-encoding), "…-TRANSCODE.mov" that plays
      in Drive, probed with the same results as the MXF.
- [ ] **63. Trim an MXF.** *Expect:* "…-TRIM.mov".
- [ ] **64. With in and out points set.** *Expect:* the list and the question say only that part
      comes along; the result is "…-TRIM-TRANSCODE…", trimmed and converted.
- [ ] **65. A heavily compressed clip** (a few Mbit/s). *Expect:* refused or warned about.
- [ ] **66. Too big** (a long clip to ProRes 422 HQ). *Expect:* refused, naming the size, until
      it is trimmed.
- [ ] ⏸ **67. A converted clip sent to playout** (when DMC is staffed). *Expect:* DMC accepts it.

#### A new frame rate (frames repeated)

- [x] **75. A 23.976 clip to a 50 fps profile** (e.g. Krantz2). *Expect:* the profile lists
      "23,976 → 50 fps" and the warning that frames are repeated; the new clip
      "…-TRANSCODE.mp4" probes as 50 fps, has the same duration, and plays in sync.
- [ ] **76. With in and out points.** *Expect:* the new clip starts and ends on the frames you
      chose (allow one 50p frame either side).
- [ ] **77. A phone clip at 29.97 or 30.** *Expect:* 50 fps, the same length, sound in sync.
- [ ] **78. An interlaced clip to another frame rate.** *Expect:* refused: "Bildfrekvensen kan
      inte ändras på sammanflätade klipp än."

## Bilder → Lista bilder i Google Drive

- [x] **68. List the images.** *Expect:* "Image Assets" fills with every image in the Images
      folder and its subfolders, sorted by Path; the toast says "Listade n bilder från Drive"; the
      count matches the master schedule's "Elmo images" (excluding its "Missing in Drive" rows).
- [x] **69. Width, Height, Aspect.** *Expect:* right for a 16:9 image (1920, 1080, 16:9), a 2:3
      EPG image (2:3), and a phone photo taken upright (portrait, not swapped). An image a pixel
      off (1920 × 1081) shows 1.78, not 16:9. An SVG has none.
- [ ] **70. Run it again** after deleting or moving an image in Drive. *Expect:* its row goes or
      moves; no stale rows are left at the bottom. The Drive modified cell opens the image.

### Normalisera bilder

- [x] **71. The question.** Bilder → Normalisera bilder. *Expect:* "Normalisera n bilder?" with
      how many are landscape and portrait, the warning that originals cannot be restored, and
      what is left alone (square, rotated photos, other formats). No starts nothing.
- [x] **72. A run.** Answer Yes. *Expect:* within minutes a mail "Bilderna är normaliserade",
      listing what changed; Image Assets is rebuilt and those images are 1920 × 1080 or
      720 × 1080. In Drive, the image looks stretched as expected and Manage versions shows only one.
- [x] **73. Again.** *Expect:* "Alla bilder har redan rätt storlek".
- [ ] **74. Elmo.** In the master schedule, Lista bilder shows the images as changed, and Ladda upp
      sends them.

## Other users 👥

- [ ] **27. A colleague picks a folder in Action.** *Expect:* the move works (it runs with the
      trigger owner's access). Note whether they see the "Moving …" message.
- [ ] **28. A colleague chooses Inkorg → Uppdatera inkorgarna** with an unprobed video in the
      inbox. *Expect:* it is probed. If they lack permission on the probe job, the message says
      "analysen startade inte": give them the roles below.
- [ ] **29. A colleague chooses Send to Playout.** *Expect:* it works without any role of their
      own (it runs as the edit trigger's owner), and the job's log names the colleague.

For 28, everyone who refreshes the inbox needs `roles/run.jobsExecutorWithOverrides` and
`roles/run.viewer` on the media-probe job (docs/dmc-transfer.md, step 7), best given through a
Google group.
