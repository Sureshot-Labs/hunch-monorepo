#!/usr/bin/env bash
# Install with the sibling compose file in /opt/hunch-intel-jobs. Pin the
# running API image once per invocation (including all three Map stages).
set -euo pipefail
job="${1:-}"
case "$job" in
  wallet-intel|holder-research|agent-theses|ai-map|probe) ;;
  *) echo "Unknown intel job" >&2; exit 64 ;;
esac
dir="$(cd "$(dirname "$0")" && pwd)"
# During a release there can briefly be no API container. Wait only for that
# case, before any work begins. Never retry a paid or partially written stage.
for attempt in {1..31}; do
  image="$(docker inspect --type container --format '{{.Image}}' hunch-api 2>/dev/null || true)"
  if [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]; then break; fi
  if [[ "$attempt" == 31 ]]; then echo "No deployed API image for $job" >&2; exit 1; fi
  sleep 2
done
export HUNCH_INTEL_JOB_IMAGE="$image"
compose=(docker-compose -p hunch-intel-jobs --env-file /opt/hunch/.env -f "$dir/docker-compose.intel-jobs.yml")
run=("${compose[@]}" run --rm --no-deps -T --name "hunch-cron-$job" intel)
if [[ "$job" == probe ]]; then
  "${compose[@]}" config --quiet
  "${run[@]}" /usr/bin/timeout 15s node -e '
    const fs = require("node:fs");
    for (const script of ["wallet-intel-refresh","ai-holder-research-runner","agent-theses-runner","ai-map-build-runner","ai-map-search-runner","ai-map-signals-runner"])
      fs.accessSync("/app/apps/api/dist/"+script+".js");
    fs.accessSync("/app/packages/config/dist/run-with-secrets.js");
    if (!process.env.HUNCH_SECRET_BUNDLES) process.exit(1);
    Promise.all(["postgres","redis"].map(host=>require("node:dns").promises.lookup(host))).then(()=>console.log("Intel job preflight OK"));
  '
  exit 0
fi
stage(){
  local name="$1" duration="$2" rc=0
  shift 2
  echo "[intel-job] start $name image=$image at=$(date -u +%FT%TZ)"
  "${run[@]}" /usr/bin/timeout --kill-after=30s "$duration" node /app/packages/config/dist/run-with-secrets.js "/app/apps/api/dist/$name.js" "$@" || rc=$?
  echo "[intel-job] end $name rc=$rc at=$(date -u +%FT%TZ)"
  return "$rc"
}
case "$job" in
  wallet-intel) stage wallet-intel-refresh 55m ;;
  holder-research) stage ai-holder-research-runner 10m --call-model --external-search --persist --no-dry-run ;;
  agent-theses) stage agent-theses-runner 10m ;;
  ai-map)
    # The existing host flock covers the entire 6-hour pipeline.
    for step in build search signals; do
      stage "ai-map-$step-runner" 110m >> "/opt/hunch-data/logs/ai-map-$step.log" 2>&1
    done ;;
esac
