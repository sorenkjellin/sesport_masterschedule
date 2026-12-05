// The ingest API's entry point. One image, two uses:
//   the Cloud Run service (ingest-api): the delivery API for suppliers (server.js);
//   the Cloud Run job (ingest-copy), with MODE=copy and DELIVERY_ID: copies one received file into
//   Inbox/Video (copy.js).
//
// Settings (environment variables, set when deploying: scripts/deploy-ingest-api.sh):
//   BUCKET            the bucket for uploads and deliveries, without gs://
//   PROJECT, REGION   where the copy job is
//   COPY_JOB          the copy job's name
//   INBOX_FOLDER_ID   Inbox/Video in Drive (the job's)
//   SPREADSHEET_ID    the master schedule (its Program tab has the sports and leagues)
//   SPORTS_RANGE      default Program!A2:B
//   INBOX_SPREADSHEET_ID   the Asset Manager (its Video Inbox has the verdicts: verdict.js)
//   SUPPLIERS_FILE    the suppliers and their key hashes (suppliers.js), mounted from Secret Manager
//   PUSH_AUDIENCE, PUSH_SERVICE_ACCOUNT   what Pub/Sub's pushes must carry (pushAuth.js)
//   PORT              set by Cloud Run
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const { googleApi } = require('./google');
const { deliveryStore } = require('./deliveries');
const { loadSuppliers } = require('./suppliers');
const { pushVerifier } = require('./pushAuth');
const { deliveryService } = require('./server');
const { copyDelivery } = require('./copy');

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function main() {
  const api = googleApi();
  const bucket = required('BUCKET');
  const store = deliveryStore(api.storage, bucket);

  if (process.env.MODE === 'copy') {
    await copyDelivery(api, store, { bucket, inboxFolderId: required('INBOX_FOLDER_ID') }, required('DELIVERY_ID'));
    return;
  }

  const service = deliveryService({
    api, store,
    suppliers: loadSuppliers(fs.readFileSync(process.env.SUPPLIERS_FILE || '/secrets/suppliers.json', 'utf8')),
    verifyPush: pushVerifier({ audience: required('PUSH_AUDIENCE'), email: required('PUSH_SERVICE_ACCOUNT') }),
    cfg: {
      bucket, project: required('PROJECT'), region: required('REGION'), copyJob: required('COPY_JOB'),
      spreadsheetId: required('SPREADSHEET_ID'), sportsRange: process.env.SPORTS_RANGE || 'Program!A2:B',
      inboxSpreadsheetId: required('INBOX_SPREADSHEET_ID'), inboxSheet: 'Video Inbox',
    },
  });
  const port = Number(process.env.PORT || 8080);
  http.createServer((req, res) => { service.handle(req, res); }).listen(port, () => console.log(`Listening on ${port}`));
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
