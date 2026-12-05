#!/bin/bash
# Tests the ingest API, builds its image once, and deploys it twice to Cloud Run: as the service
# suppliers call, and as the job that copies uploads into Inbox/Video (MODE=copy). Settings in
# services/ingest-api/job.env (copy job.env.example). Needs gcloud, logged in as someone who may
# deploy to the project. One-time setup first: docs/ingest-api.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/services/ingest-api"
if [ ! -f "$dir/job.env" ]; then
  echo "Copy services/ingest-api/job.env.example to job.env and fill it in first." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$dir/job.env"
for v in GCP_PROJECT REGION SERVICE COPY_JOB SERVICE_ACCOUNT PUSH_SERVICE_ACCOUNT BUCKET INBOX_FOLDER_ID SPREADSHEET_ID INBOX_SPREADSHEET_ID SUPPLIERS_SECRET; do
  if [ -z "${!v:-}" ]; then echo "$v is empty in job.env" >&2; exit 1; fi
done

echo "Running the tests (the receiver, and the supplier's client against it)..."
(cd "$root" && node --test --test-reporter=dot "services/ingest-api/test/*.test.js" "tools/ingest-client/test/*.test.js") || {
  echo "Tests failed: nothing was deployed." >&2
  exit 1
}

sa="$SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com"
image="$REGION-docker.pkg.dev/$GCP_PROJECT/cloud-run-source-deploy/ingest-api:$(date +%Y%m%d-%H%M%S)"
echo "Building $image..."
gcloud builds submit "$dir" --project "$GCP_PROJECT" --region "$REGION" --tag "$image" --quiet

# The service: public (suppliers have no Google account; the key is checked by the service), small,
# a request is a few small JSON reads and writes. The files go straight to Cloud Storage, not through it.
gcloud run deploy "$SERVICE" \
  --project "$GCP_PROJECT" \
  --region "$REGION" \
  --image "$image" \
  --service-account "$sa" \
  --no-invoker-iam-check \
  --set-env-vars "BUCKET=$BUCKET,PROJECT=$GCP_PROJECT,REGION=$REGION,COPY_JOB=$COPY_JOB,SPREADSHEET_ID=$SPREADSHEET_ID,INBOX_SPREADSHEET_ID=$INBOX_SPREADSHEET_ID,PUSH_AUDIENCE=ingest-api-push,PUSH_SERVICE_ACCOUNT=$PUSH_SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com" \
  --set-secrets "/secrets/suppliers.json=$SUPPLIERS_SECRET:latest" \
  --cpu 1 \
  --memory 512Mi \
  --max-instances 4 \
  --timeout 60 \
  --quiet

# The copy job: one delivery per execution, 64 MiB in memory at a time. No retries: a failed copy
# marks the delivery failed (its error is in the delivery's internal.copyError and the job's log).
gcloud run jobs deploy "$COPY_JOB" \
  --project "$GCP_PROJECT" \
  --region "$REGION" \
  --image "$image" \
  --service-account "$sa" \
  --set-env-vars "MODE=copy,BUCKET=$BUCKET,INBOX_FOLDER_ID=$INBOX_FOLDER_ID" \
  --tasks 1 \
  --max-retries 0 \
  --task-timeout 2h \
  --cpu 1 \
  --memory 1Gi \
  --quiet

url="$(gcloud run services describe "$SERVICE" --project "$GCP_PROJECT" --region "$REGION" --format 'value(status.url)')"
echo
echo "Deployed: $url"
echo "Checking the live setup (scripts/check-ingest-api.sh; with SESPORT_INGEST_KEY set it also checks the shares)..."
"$root/scripts/check-ingest-api.sh" || echo "Some checks failed: see above." >&2
echo "Try it: SESPORT_INGEST_API=$url SESPORT_INGEST_KEY=<the key> node tools/ingest-client/upload.js"
