#!/bin/bash
# Post-deploy checks for the ingest API (docs/ingest-api.md): reads the live setup and says PASS,
# WARN or FAIL for each part. Only reads: nothing is delivered, started or changed. Run by
# scripts/deploy-ingest-api.sh after a deploy, and by hand whenever something looks wrong.
#
#   scripts/check-ingest-api.sh
#
# With a supplier's key in SESPORT_INGEST_KEY (e.g. SESPORT_INGEST_KEY="$(cat ~/ingest-key-Sportway.txt)"),
# it also reads the sports and intentions as a supplier would, which proves the two spreadsheet shares.
# Settings from services/ingest-api/job.env. Needs gcloud, logged in as someone who may read the project.
set -uo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck disable=SC1091
source "$root/services/ingest-api/job.env"
export CLOUDSDK_CORE_PROJECT="$GCP_PROJECT"
failed=0
warned=0
pass() { printf 'PASS  %-34s %s\n' "$1" "$2"; }
warn() { printf 'WARN  %-34s %s\n' "$1" "$2"; warned=$((warned + 1)); }
fail() { printf 'FAIL  %-34s %s\n' "$1" "$2"; failed=$((failed + 1)); }

url="$(gcloud run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)' 2>/dev/null)"
if [ -z "$url" ]; then
  fail "Service" "$SERVICE is not deployed in $REGION"
else
  code="$(curl -s -o /dev/null -w '%{http_code}' "$url/health")"
  [ "$code" = 200 ] && pass "Service" "$url answers /health" || fail "Service" "$url/health answered $code"
fi

if gcloud run jobs describe "$COPY_JOB" --region "$REGION" --format 'value(metadata.name)' >/dev/null 2>&1; then
  pass "Copy job" "$COPY_JOB is deployed"
else
  fail "Copy job" "$COPY_JOB is not deployed in $REGION"
fi

if gcloud storage buckets describe "gs://$BUCKET" --format 'value(name)' >/dev/null 2>&1; then
  pass "Bucket" "gs://$BUCKET"
else
  fail "Bucket" "gs://$BUCKET cannot be read"
fi

topic="$(gcloud storage buckets notifications list "gs://$BUCKET" --format json 2>/dev/null |
  node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{const l=JSON.parse(b||"[]").map(n=>n["Notification Configuration"]||n).filter(n=>(n.event_types||[]).includes("OBJECT_FINALIZE")&&n.object_name_prefix==="uploads/");console.log(l.length+" "+(l[0]?l[0].topic.split("/").pop():""))})')"
case "$topic" in
  "1 "*) pass "Upload notices" "uploads/ → topic ${topic#1 }" ;;
  "0 "*) fail "Upload notices" "the bucket does not tell Pub/Sub about finished uploads (docs/ingest-api.md, setup)" ;;
  *) warn "Upload notices" "${topic%% *} notifications for uploads/: each upload is announced more than once" ;;
esac

endpoint="$(gcloud pubsub subscriptions describe ingest-uploads-push --format 'value(pushConfig.pushEndpoint)' 2>/dev/null)"
# The service has two addresses (…-<hash>-lz.a.run.app and …-<project number>.<region>.run.app): either will do.
if [[ "$endpoint" =~ ^https://$SERVICE-[a-z0-9.-]+\.run\.app/internal/uploaded$ ]]; then
  pass "Pub/Sub push" "to $endpoint"
else
  fail "Pub/Sub push" "ingest-uploads-push pushes to \"$endpoint\", not the service's /internal/uploaded"
fi

sweep="$(gcloud scheduler jobs list --location europe-west1 --format 'csv[no-heading](name,state,status.code,lastAttemptTime)' 2>/dev/null | grep 'ingest-sweep' | head -1)"
if [ -z "$sweep" ]; then
  fail "Sweep schedule" "no Cloud Scheduler job ingest-sweep in europe-west1: no verdicts, reviews or callbacks"
else
  IFS=, read -r _ state status last <<< "$sweep"
  if [ "$state" != ENABLED ]; then fail "Sweep schedule" "ingest-sweep is $state"
  elif [ -n "$status" ] && [ "$status" != 0 ]; then warn "Sweep schedule" "ingest-sweep's last run failed (code $status, $last)"
  else pass "Sweep schedule" "ingest-sweep every minute; last run $last"
  fi
fi

suppliers="$(gcloud secrets versions access latest --secret "$SUPPLIERS_SECRET" 2>/dev/null |
  node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{try{const l=JSON.parse(b).suppliers||[];console.log(l.map(s=>s.name+(s.enabled===false?" (off)":"")+(s.callbackSecret?" with callback secret":"")).join(", "))}catch(e){console.log("")}})')"
if [ -n "$suppliers" ]; then
  pass "Supplier keys" "$SUPPLIERS_SECRET: $suppliers (hashes only)"
else
  fail "Supplier keys" "$SUPPLIERS_SECRET cannot be read, or lists no suppliers"
fi

if [ -n "${SESPORT_INGEST_KEY:-}" ] && [ -n "$url" ]; then
  count() { curl -s -H "Authorization: Bearer $SESPORT_INGEST_KEY" "$url$1" | node -e "let b='';process.stdin.on('data',c=>b+=c).on('end',()=>{try{console.log((JSON.parse(b)['$2']||[]).length)}catch(e){console.log(-1)}})"; }
  n="$(count /v1/sports sports)"
  [ "$n" -gt 0 ] 2>/dev/null && pass "Master schedule share" "$n sports from the Program tab" ||
    fail "Master schedule share" "no sports: share the master schedule with $SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com (Viewer)"
  n="$(count /v1/intentions intentions)"
  [ "$n" -gt 0 ] 2>/dev/null && pass "Asset Manager share" "$n intentions from Video Profiles" ||
    fail "Asset Manager share" "no intentions: share the Asset Manager with $SERVICE_ACCOUNT@$GCP_PROJECT.iam.gserviceaccount.com (Viewer)"
else
  warn "Spreadsheet shares" "not checked: set SESPORT_INGEST_KEY to a supplier's key to read the sports and intentions"
fi

echo
echo "$failed failed, $warned warnings"
[ "$failed" = 0 ]
