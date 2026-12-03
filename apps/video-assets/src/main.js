// The Video Assets app: the script bound to the Asset Manager spreadsheet. It lists the videos in
// the Drive "Video" folder (and the images in "Images": images.js), sends the videos to recipients such as Playout from their Action column
// (recipients.js; Playout is delivered by DMC, dmcTransfer.js),
// and emails about new files in the watched asset folder (assetWatcher.js), listing what is in
// Inbox/Video and Inbox/Images in their own tabs (inbox.js). lib.js (shared by all seSport apps)
// is added at deploy.
//
// The Apps Script project uses the Google Cloud project that holds the DMC transfer job, whose
// sign-in is limited to sesport.tv accounts. That is why this lives apart from the master schedule,
// which people outside sesport.tv use too.
//
// Script Properties (Project Settings -> Script Properties):
//   VIDEO_FOLDER_ID    ID of the Drive "Video" folder (from its URL)
//   IMAGES_FOLDER_ID   ID of the Drive "Images" folder, whose subfolders images are moved to,
//                      and which Bilder → Lista bilder i Google Drive lists (images.js)
//   DMC_GCP_PROJECT, DMC_REGION, DMC_JOB                   see dmcTransfer.js
//   PROBE_JOB                                              see mediaProbe.js
//   PROXY_BUCKET, PROXY_KEY_ID, PROXY_KEY_SECRET, PROXY_JOB  see player.js (Inkorg → Visa och ändra valt klipp)
//   WATCH_FOLDER_ID, WATCH_RECIPIENTS, WATCH_SUBJECT_PREFIX, WATCH_RUN_AS   see assetWatcher.js

const TIME_ZONE = 'Europe/Stockholm';

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Video')
    .addItem('Lista videor i Google Drive', 'listDriveVideos')
    .addItem('Analysera videor utan metadata', 'probeAssetsWithoutMetadata')
    .addToUi();

  SpreadsheetApp.getUi().createMenu('Inkorg')
    .addItem('Uppdatera inkorgarna', 'refreshInboxLists')
    .addItem('Validera videor', 'validateVideoInbox')
    .addSeparator()
    .addItem('Visa och ändra valt klipp', 'showSelectedVideo')
    .addToUi();

  SpreadsheetApp.getUi().createMenu('Bilder')
    .addItem('Lista bilder i Google Drive', 'listDriveImages')
    .addItem('Normalisera bilder', 'normaliseImages')
    .addToUi();
}

