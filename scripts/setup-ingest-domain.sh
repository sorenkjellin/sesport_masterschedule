#!/bin/bash
# Puts the ingest API behind https://ingest.sesport.tv (docs/ingest-api.md, "The public address"):
# a global external Application Load Balancer with a fixed IP address and a Google-managed
# certificate, in front of the Cloud Run service. About $18 a month (the forwarding rule); the clips
# never pass through it (they go to storage.googleapis.com).
#
#   scripts/setup-ingest-domain.sh          creates what is missing, then prints the IP address
#   scripts/setup-ingest-domain.sh status   the IP address, what DNS answers, and the certificate
#
# Each part is created only if it does not exist yet, so it can be run again. Settings from
# services/ingest-api/job.env; DOMAIN may be set to use another name.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck disable=SC1091
source "$root/services/ingest-api/job.env"
export CLOUDSDK_CORE_PROJECT="$GCP_PROJECT"
DOMAIN="${DOMAIN:-ingest.sesport.tv}"
IP=ingest-api-ip
NEG=ingest-api-neg
BACKEND=ingest-api-backend
URLMAP=ingest-api-lb
CERT=ingest-api-cert
PROXY=ingest-api-https
RULE=ingest-api-https-rule

address() { gcloud compute addresses describe "$IP" --global --format 'value(address)'; }

if [ "${1:-}" = status ]; then
  ip="$(address)"
  echo "IP address:    $ip"
  echo "DNS answers:   $(dig +short A "$DOMAIN" | tr '\n' ' ')"
  dig +short AAAA "$DOMAIN" | grep -q . && echo "               (and IPv6: $(dig +short AAAA "$DOMAIN" | tr '\n' ' '): remove it)"
  gcloud compute ssl-certificates describe "$CERT" --global \
    --format 'value(managed.status,managed.domainStatus)' | sed 's/^/Certificate:   /'
  exit 0
fi

exists() { "$@" >/dev/null 2>&1; }

gcloud services enable compute.googleapis.com

exists gcloud compute addresses describe "$IP" --global ||
  gcloud compute addresses create "$IP" --global --ip-version IPV4

exists gcloud compute network-endpoint-groups describe "$NEG" --region "$REGION" ||
  gcloud compute network-endpoint-groups create "$NEG" --region "$REGION" \
    --network-endpoint-type serverless --cloud-run-service "$SERVICE"

if ! exists gcloud compute backend-services describe "$BACKEND" --global; then
  gcloud compute backend-services create "$BACKEND" --global --load-balancing-scheme EXTERNAL_MANAGED
  gcloud compute backend-services add-backend "$BACKEND" --global \
    --network-endpoint-group "$NEG" --network-endpoint-group-region "$REGION"
fi

exists gcloud compute url-maps describe "$URLMAP" --global ||
  gcloud compute url-maps create "$URLMAP" --global --default-service "$BACKEND"

exists gcloud compute ssl-certificates describe "$CERT" --global ||
  gcloud compute ssl-certificates create "$CERT" --global --domains "$DOMAIN"

exists gcloud compute target-https-proxies describe "$PROXY" --global ||
  gcloud compute target-https-proxies create "$PROXY" --global --url-map "$URLMAP" --ssl-certificates "$CERT"

exists gcloud compute forwarding-rules describe "$RULE" --global ||
  gcloud compute forwarding-rules create "$RULE" --global --load-balancing-scheme EXTERNAL_MANAGED \
    --address "$IP" --target-https-proxy "$PROXY" --ports 443

echo
echo "Point $DOMAIN at $(address) (an A record; no AAAA). The certificate is issued once DNS answers"
echo "with that address, usually within an hour: scripts/setup-ingest-domain.sh status"
