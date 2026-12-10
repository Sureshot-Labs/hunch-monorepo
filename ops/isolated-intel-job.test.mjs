import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = readFileSync(
  new URL("./isolated-intel-job.sh", import.meta.url),
  "utf8",
).replace('>> "/opt/hunch-data/logs/ai-map-$step.log" 2>&1', "");
const digest = "sha256:" + "a".repeat(64);
function run(job, fail = "") {
  return spawnSync(
    "bash",
    [
      "-c",
      `
    docker(){ echo "$0 inspect" >&2; echo "${digest}"; }
    docker-compose(){
      echo "$HUNCH_INTEL_JOB_IMAGE $*"
      if [[ -n "$2FAIL" && "$*" == *"$2FAIL"* ]]; then return 7; fi
    }
    ${script}`.replaceAll("$2FAIL", fail || "not-a-stage"),
      "test-job",
      job,
    ],
    { encoding: "utf8" },
  );
}
test("one pinned API image, independent compose project, only scheduled flags", () => {
  for (const [job, duration, runner] of [
    ["wallet-intel", "55m", "wallet-intel-refresh.js"],
    ["agent-theses", "10m", "agent-theses-runner.js"],
    [
      "holder-research",
      "10m",
      "ai-holder-research-runner.js --call-model --external-search --persist --no-dry-run",
    ],
    ["ai-map", "110m", "ai-map-signals-runner.js"],
  ]) {
    const result = run(job);
    assert.equal(result.status, 0, result.stderr);
    const calls = result.stdout.split("\n").filter((l) => l.startsWith(digest));
    assert.equal(calls.length, job === "ai-map" ? 3 : 1);
    assert.ok(
      calls.every(
        (l) =>
          l.includes("-p hunch-intel-jobs") &&
          l.includes(
            "run --rm --no-deps -T --name hunch-cron-" +
              job +
              " intel /usr/bin/timeout --kill-after=30s " +
              duration,
          ),
      ),
    );
    assert.ok(calls.at(-1).endsWith("/" + runner));
  }
});
test("abort on failed search without billing another stage or retry", () => {
  const result = run("ai-map", "ai-map-search-runner.js");
  assert.equal(result.status, 7);
  assert.equal(result.stdout.split("ai-map-search-runner.js").length, 2);
  assert.doesNotMatch(result.stdout, /signals-runner/);
  assert.equal(run("other").status, 64);
});
