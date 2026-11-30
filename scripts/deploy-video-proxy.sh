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
for v in GCP_PROJECT REGION JOB SERVICE_ACCOUNT BUCKET; do
  if [ -z "${!v:-}" ]; then echo "$v is empty in job.env" >&2; exit 1; fi
done

echo "Running the job's tests..."
(cd "$dir" && npm test --silent -- --test-reporter=dot) || {
  echo "Tests failed: nothing was deployed." >&2
  exit 1
}

# FILE_ID, OBJECT and REQUESTED_BY are added by the Asset Manager for each run. One video per
# execution. The proxy is written to the job's memory before it is uploaded (about 1 GB per hour
# of video), hence the memory. No retries: the status in the bucket says why it failed, and the
# next "Visa vald video" starts it again.
gcloud run jobs deploy "$JOB" \
  --project "$GCP_PROJECT" \
  --region "$REGION" \
  --source "$dir" \
  --service-account "$SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com" \
  --set-env-vars "BUCKET=$BUCKET" \
  --tasks 1 \
  --max-retries 0 \
  --task-timeout 3h \
  --cpu 4 \
  --memory 8Gi

echo
echo "Deployed. Video → Visa vald video in the Asset Manager starts it."
