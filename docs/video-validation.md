# Validating videos against their intention

Each video in **Video Inbox** has an **Intention** (column D): what it is for, one of the quality
profiles in the **Video Profiles** tab of the Asset Manager. A probed video is validated against
that profile only (see docs/media-probe.md for the probing). The code is
`apps/video-assets/src/validation.js`.

## The Video Profiles tab

One row per profile, with its name in column A. Add, change or remove profiles at any time; the
videos are validated again as soon as a profile is edited.

The other columns are rules, under headers that name Video Inbox columns:

- **`Min <column>` / `Max <column>`**: a lower or upper limit, e.g. *Max duration* (a duration,
  typed as `0:01:30`), *Min MBit*, *Max Mbit*.
- **Any other header** must be a Video Inbox column (*Frame rate*, *Width*, *Codec*, *Scan*,
  *Bit depth*, *Alpha*, *Audio* …), and the video must have one of the values in the cell.
  Several values are separated by `/`: `8/10`, `none / stereo (2 ch)`.
- **`*`** stands for any text, in any column but Min and Max: `ProRes 422*` allows ProRes 422, ProRes 422 HQ, ProRes 422 LT
  and ProRes 422 Proxy (but not ProRes 4444); `H.26*` allows H.264 and H.265.
- **An empty cell** allows anything.

Upper and lower case do not matter, and decimals may be written with a comma (`29,97`). A column
whose header names no Video Inbox column is ignored; the post-deploy check **Video Profiles** names
it.

## The intention

- **Intention** (column D) is a dropdown of the profiles' names (Video Profiles, column A). Other
  text is kept, with Sheets' warning triangle.
- A clip delivered through the ingest API gets the intention the supplier gave (docs/ingest-api.md).
  For a clip uploaded by hand, someone chooses one.
- The intention is stored on the file (Drive property `sesport.intention`), so it survives the tab
  being rebuilt and follows the clip into production. Choosing or changing one validates the row
  straight away, through the installed edit trigger (handleEdit). Pasting over several rows works
  too, and emptying the cell removes the intention.
- Upper and lower case, and spaces around the name, do not matter.

## What the videos get

| | Marks | Action |
|---|---|---|
| No intention, or one that is no profile | **Intention** light red, note *Missing valid intention* | Delete |
| Probed, meets its profile | the name's note starts *Approved for: &lt;intention&gt;* | the Video subfolders and Delete |
| Probed, does not meet it | the row greyed out; the failing cells light red, each with a note saying what the profile requires: *Frame rate should be 50*, *Max Mbit is 40*, *Min MBit is 12* | Delete |
| Not probed yet (*Queued*, *Probing*), with a valid intention | none | none yet |
| Could not be probed (*Error*), or not a video | none | Delete |

The name's note also carries what a supplier delivered the clip with through the ingest API, after
the approval and an empty line: *Supplier*, *Title*, *Sport*, *League*, *Rights*, *Editor* and
*Description*, a line each (empty ones left out). It is written when the tab is rebuilt, and kept
by validation.

## When it runs

- When Video Inbox is rebuilt (the asset watcher, or Inkorg → Uppdatera inkorgarna).
- When a profile or an intention is edited (by the installed edit trigger, handleEdit: see
  docs/inbox-actions.md).
- On the asset watcher's runs, every minute: probe results are written by the probe job through
  the Sheets API, which does not count as an edit, so a new result is validated within a minute or
  so. A run only validates when something it depends on changed since the last validation (Video
  Inbox's contents, the profiles, the Video subfolders; a fingerprint is kept in the Script
  Property VALIDATION_FINGERPRINT), and a run is skipped while the Action column is moving a file.
- **Inkorg → Validera videor**, any time.

The marks (colours and notes) of Video Inbox's rows are set by validation; colours or notes added
there by hand are replaced at the next run.

## Before intentions (until 2026-12-05)

Each video was validated against every profile, and approved for all it met. A video that met none
was compared with the profiles that allowed its codec, and the nearest one was named in the notes.
The supplier now says what a clip is for, so it is held to that profile only.
