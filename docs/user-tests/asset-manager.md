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

- [ ] **12. One clip per profile.** *Expect:* "Approved for:" with the right profiles on each.
- [ ] **13. A shared rule broken** (e.g. 25 fps). *Expect:* the row grey, Frame rate light red,
      note "Frame rate should be 50".
- [ ] **14. Too long, or the wrong bitrate, for its codec.** *Expect:* notes such as "Max duration
      is … when using …" or "Max Mbit is … when using …".
- [ ] **15. Edit a profile** (e.g. Max Mbit). *Expect:* the videos are validated again at once.

## The Action column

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
- [ ] **25b. Send a clip that is already on its way.** *Expect:* nothing is sent, and a message
      says it is on its way.
- [ ] **25c. Delete from Video Assets.** Choose Delete for a clip you can spare. *Expect:* the row
      goes, and the file is in the shared drive's trash (restorable for 30 days).
- [ ] ⏸ **26. The old test file.** Ask DMC to delete "TEST ONLY - FAKE COMMERCIAL - TEST.mp4".

## Inkorg → Visa och trimma vald video

Set it up first (docs/video-proxy.md).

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

### Saving and undoing a trim

Use clips you can spare.

- [ ] **44. Spara trim… without points.** *Expect:* greyed out; with an in or out point set, it
      can be clicked.
- [ ] **45. Trim a ProRes clip.** *Expect:*
      - a question naming the part kept and its length;
      - then "Trimmar klippet…", "Sparar…", "Gör en förhandsvisning…";
      - then the trimmed clip, whose first frame is the old in point (the burnt-in timecode
        restarts at 00:00:00:00, and the picture matches), with a green line saying it is trimmed.
- [ ] **46. In Drive** (Manage versions). *Expect:* two versions, the older one the original; the
      file's ID, name and folder unchanged.
- [ ] **47. In the sheet.** *Expect:* the clip's Video Inbox row is probed again ("Queued …"), with
      the new Duration, and validated.
- [ ] **48. Trim an H.264 MP4.** *Expect:* the same, and it plays everywhere it played before.
- [ ] **50. Ångra trim…** *Expect:* a question, then the original back (its length and picture), and
      Drive has three versions.
- [ ] **51. Changed meanwhile.** Open a clip, upload a new version of it in Drive, then Spara trim.
      *Expect:* "Klippet har ändrats sedan fönstret öppnades", and nothing changed.
- [ ] **52. Close the window during a trim, and open the clip again.** *Expect:* the window shows the
      trim's progress, then the trimmed clip.
- [ ] 👥 **53. A colleague trims a clip.** *Expect:* it works; Ångra trim names who trimmed it.

### Proxies in advance, and leaving the inbox

- [ ] **54. A new video in Inbox/Video.** *Expect:* Ready to trim says "Waiting to start job...",
      then "Working on it...", then "Yes"; once it says Yes, the window opens it at once.
- [ ] **54b. Videos already in the inbox.** Inkorg → Uppdatera inkorgarna. *Expect:* each gets "Yes"
      (proxy there) or starts as above. Clear one cell and refresh: it is looked at again.
- [ ] **54c. Trim a clip.** *Expect:* its Ready to trim says "Working on it...", then "Yes".
- [ ] **55. Move a trimmed clip to production.** *Expect:* in Drive (Manage versions) it has one
      version; it no longer has a proxy (the bucket's `proxies/<its ID>-…` are gone).
- [ ] **56. Delete a clip from the inbox.** *Expect:* its proxies are gone; the file is in the trash.

### Konvertera… (phase 1: codec, container, size, audio)

Use clips you can spare, and at least one profile the clip fails only on codec or audio.

- [ ] **57. The list.** Open a clip no profile approves, and Konvertera…. *Expect:* every profile,
      the possible ones first, each with what changes, a size and a time; the rest with a reason
      (e.g. "Bildfrekvensen 30 kan inte ändras än"); a profile that approves it: "Godkänns redan".
- [ ] **58. H.264 .mp4 → a ProRes profile.** *Expect:* "Konverterar klippet… n %", "Sparar…", the
      clip back, renamed to .mov (window notice and Video Inbox's Name); then probed again and
      "Approved for:" that profile. Note the estimated and the real time.
- [ ] **59. In Drive.** *Expect:* it plays in Drive's player; Manage versions has the original;
      the file's ID and folder are unchanged.
- [ ] **60. Ångra konvertering…** *Expect:* the original back, with its old name and type (.mp4).
- [ ] **61. Audio only** (a ProRes clip with stereo, to a profile wanting 8 × mono). *Expect:*
      ProRes unchanged ("…, .mov" without "→"), 8 mono tracks: 1 and 2 the stereo pair, the rest
      silent.
- [ ] **62. An MXF.** Byt till .mov. *Expect:* quick (no re-encoding), the clip is now a .mov that
      plays in Drive, and is probed with the same results.
- [ ] **63. Trim an MXF.** *Expect:* the trimmed clip is a .mov (renamed).
- [ ] **64. With in and out points set.** *Expect:* the list and the question say only that part is
      kept; the result is trimmed and converted.
- [ ] **65. A heavily compressed clip** (a few Mbit/s). *Expect:* refused or warned about.
- [ ] **66. Too big** (a long clip to ProRes 422 HQ). *Expect:* refused, naming the size, until
      it is trimmed.
- [ ] ⏸ **67. A converted clip sent to playout** (when DMC is staffed). *Expect:* DMC accepts it.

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
