#!/bin/bash
# Tests the video proxy job, then builds and deploys it to Cloud Run from services/video-proxy with
# the settings in services/video-proxy/job.env (copy job.env.example). Needs gcloud, logged in as
# someone who may deploy to the project. See docs/video-proxy.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/services/video-proxy"
if [ ! -f "$dir/job.env" ]; then
  echo "Copy services/video-proxy/job.env.example to job.env and fill it in first." >&2
  exit 1
fi
# shellcheck disable=SC1091
source "$dir/job.env"
for v in GCP_PROJECT REGION JOB SERVICE_ACCOUNT BUCKET SPREADSHEET_ID; do
  if [ -z "${!v:-}" ]; then echo "$v is empty in job.env" >&2; exit 1; fi
done

echo "Running the job's tests..."
(cd "$dir" && npm test --silent -- --test-reporter=dot) || {
  echo "Tests failed: nothing was deployed." >&2
  exit 1
}

# MODE, FILE_ID, OBJECT, REQUESTED_BY and so on are added by the Asset Manager for each run. One
# video per execution. A proxy, or a new clip, is written to the job's memory before it is
# uploaded: up to 24 GB for a trim (TRIM_MAX_BYTES in player.js), hence 32 GiB, which needs 8 CPUs.
# No retries: the status in the bucket says why it failed, and the window offers to try again.
gcloud run jobs deploy "$JOB" \
  --project "$GCP_PROJECT" \
  --region "$REGION" \
  --source "$dir" \
  --service-account "$SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com" \
  --set-env-vars "BUCKET=$BUCKET,SPREADSHEET_ID=$SPREADSHEET_ID" \
  --tasks 1 \
  --max-retries 0 \
  --task-timeout 3h \
  --cpu 8 \
  --memory 32Gi

echo
echo "Deployed. Video Inbox (Ready for edit), Inkorg → Visa och ändra valt klipp and Bilder → Normalisera bilder start it."
