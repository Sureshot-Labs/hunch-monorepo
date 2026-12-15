import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const worldBundle = "aws-sm:/hunch/prod/indexer-world";

// Render only. Never read server env files, start services or call AWS.
for (const prebuilt of [false, true]) {
  for (const configured of [false, true]) {
    test(`World compose prebuilt=${prebuilt} configured=${configured}`, () => {
      const { services } = JSON.parse(
        execFileSync(
          "docker-compose",
          [
            "--env-file",
            "/dev/null",
            "--project-directory",
            root,
            "-f",
            "ops/docker-compose.prod.yml",
            ...(prebuilt ? ["-f", "ops/docker-compose.prebuilt.yml"] : []),
            "config",
            "--no-env-resolution",
            "--format",
            "json",
          ],
          {
            cwd: root,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HUNCH_BACKEND_IMAGE: "backend:fixture",
              HUNCH_SOCIAL_MEDIA_WORKER_IMAGE: "media:fixture",
              ...(configured
                ? { HUNCH_SECRET_BUNDLES_WORLD_SUFFIX: "," + worldBundle }
                : {}),
            },
          },
        ),
      );
      const worker = services["indexer-world"];
      assert.equal(worker.profiles, undefined);
      assert.deepEqual(worker.command.slice(-2), [
        "packages/config/dist/run-with-secrets.js",
        "apps/api/dist/indexer-world.js",
      ]);
      if (prebuilt) assert.equal(worker.image, "backend:fixture");
      assert.equal(
        worker.environment.HUNCH_SECRET_BUNDLES,
        "aws-sm:/hunch/prod/shared" + (configured ? "," + worldBundle : ""),
      );
      for (const [name, service] of Object.entries(services)) {
        const refs =
          service.environment?.HUNCH_SECRET_BUNDLES?.split(",") ?? [];
        assert.equal(
          refs.includes(worldBundle),
          configured && ["api", "indexer-world"].includes(name),
          name,
        );
      }
    });
  }
}

test("World participates in each normal service list", () => {
  for (const script of [
    "deploy-ec2",
    "deploy-ec2-prebuilt",
    "restart-all",
    "recreate-services-no-build",
  ]) {
    const source = readFileSync(
      new URL("./" + script + ".sh", import.meta.url),
      "utf8",
    );
    assert.match(source, /indexer-dflow\s+indexer-world\s+ai-worker/, script);
  }
});
