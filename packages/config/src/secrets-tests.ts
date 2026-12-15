import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildSecretBundles,
  defaultBundleRefs,
  getAwsSecretJson,
  loadRuntimeSecrets,
  parseSecretBundleRefs,
} from "./secrets.js";

type Test = {
  name: string;
  run: () => Promise<void> | void;
};

const tests: Test[] = [];

function test(name: string, run: Test["run"]): void {
  tests.push({ name, run });
}

function snapshotEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
  }
  Object.assign(process.env, snapshot);
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hunch-secrets-test-"));
}

test("parseSecretBundleRefs accepts aws-sm and bare secret ids", () => {
  assert.deepEqual(parseSecretBundleRefs("aws-sm:/a/b,/c/d"), [
    { provider: "aws-sm", secretId: "/a/b" },
    { provider: "aws-sm", secretId: "/c/d" },
  ]);
});

test("direct secret read uses the normal EC2 role without injecting keys", async () => {
  const envBefore = snapshotEnv();
  try {
    process.env.AWS_REGION = "eu-north-1";
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    delete process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
    delete process.env.TEST_DIRECT_SECRET;
    const metadata = "http://169.254.169.254/latest";
    const rolePath = `${metadata}/meta-data/iam/security-credentials/`;
    const secretId = "/hunch/prod/house-trader";
    let reads = 0;
    const fetchImpl = async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === `${metadata}/api/token`) {
        assert.equal(init?.method, "PUT");
        return new Response("test-imds-token");
      }
      if (url === rolePath || url === `${rolePath}test-ec2-role`) {
        assert.equal(
          headers.get("x-aws-ec2-metadata-token"),
          "test-imds-token",
        );
        if (url === rolePath) return new Response("test-ec2-role");
        return Response.json({
          AccessKeyId: "ec2-role-key",
          SecretAccessKey: "ec2-role-secret",
          Token: "ec2-role-session",
        });
      }
      reads++;
      assert.equal(url, "https://secretsmanager.eu-north-1.amazonaws.com/");
      assert.match(
        headers.get("authorization") ?? "",
        /Credential=ec2-role-key\//,
      );
      assert.equal(headers.get("x-amz-security-token"), "ec2-role-session");
      assert.deepEqual(JSON.parse(String(init?.body)), { SecretId: secretId });
      return Response.json({
        SecretString: JSON.stringify({ TEST_DIRECT_SECRET: "test-value" }),
      });
    };
    assert.deepEqual(await getAwsSecretJson(secretId, { fetchImpl }), {
      TEST_DIRECT_SECRET: "test-value",
    });
    assert.equal(reads, 1);
    await assert.rejects(
      getAwsSecretJson(secretId, {
        fetchImpl: async (input, init) =>
          String(input).includes("secretsmanager")
            ? Response.json(
                { __type: "AccessDeniedException" },
                { status: 400 },
              )
            : fetchImpl(input, init),
      }),
      /AccessDeniedException/,
    );
    assert.equal(process.env.TEST_DIRECT_SECRET, undefined);
  } finally {
    restoreEnv(envBefore);
  }
});

test("forbidden bundle keys are rejected before environment injection", async () => {
  const envBefore = snapshotEnv();
  try {
    process.env.AWS_REGION = "eu-north-1";
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.HUNCH_SECRETS_MODE = "strict";
    process.env.HUNCH_SECRET_BUNDLES = "aws-sm:/common";
    delete process.env.TEST_WORKLOAD_KEY;
    await assert.rejects(
      loadRuntimeSecrets({
        envPath: "/dev/null",
        logger: silentLogger,
        forbiddenBundleKeys: new Set(["TEST_WORKLOAD_KEY"]),
        fetchImpl: async () =>
          Response.json({
            SecretString: JSON.stringify({ TEST_WORKLOAD_KEY: "test-value" }),
          }),
      }),
      /contains a forbidden key/,
    );
    assert.equal(process.env.TEST_WORKLOAD_KEY, undefined);
  } finally {
    restoreEnv(envBefore);
  }
});

test("mode off keeps dotenv-only behavior", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      "HUNCH_SECRETS_MODE=off\nHUNCH_SECRET_BUNDLES=aws-sm:/x\nJWT_SECRET=local\n",
    );
    delete process.env.JWT_SECRET;
    const result = await loadRuntimeSecrets({
      envPath,
      logger: silentLogger,
      fetchImpl: failFetch,
    });
    assert.equal(result.mode, "off");
    assert.equal(result.skipped, true);
    assert.equal(process.env.JWT_SECRET, "local");
  } finally {
    restoreEnv(envBefore);
  }
});

test("optional mode falls back to dotenv if fetch fails", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      "HUNCH_SECRETS_MODE=optional\nHUNCH_SECRET_BUNDLES=aws-sm:/x\nAWS_REGION=eu-north-1\nJWT_SECRET=local\n",
    );
    delete process.env.JWT_SECRET;
    const result = await loadRuntimeSecrets({
      envPath,
      logger: silentLogger,
      fetchImpl: failFetch,
    });
    assert.equal(result.mode, "optional");
    assert.equal(result.skipped, true);
    assert.equal(process.env.JWT_SECRET, "local");
  } finally {
    restoreEnv(envBefore);
  }
});

test("optional mode reports AWS uppercase Message errors clearly", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      [
        "HUNCH_SECRETS_MODE=optional",
        "HUNCH_SECRET_BUNDLES=aws-sm:/missing",
        "AWS_REGION=eu-north-1",
        "AWS_ACCESS_KEY_ID=test",
        "AWS_SECRET_ACCESS_KEY=secret",
        "JWT_SECRET=local",
        "",
      ].join("\n"),
    );
    let logged = "";
    await loadRuntimeSecrets({
      envPath,
      logger: {
        info() {},
        warn() {},
        error(message) {
          logged = String(message);
        },
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            __type: "ResourceNotFoundException",
            Message: "Secrets Manager can't find the specified secret.",
          }),
          { status: 400, statusText: "Bad Request" },
        ),
      now: new Date("2026-05-24T00:00:00.000Z"),
    });
    assert.match(logged, /ResourceNotFoundException/u);
    assert.match(logged, /can't find the specified secret/u);
  } finally {
    restoreEnv(envBefore);
  }
});

test("optional mode does not keep partial remote values after a later bundle fails", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      [
        "HUNCH_SECRETS_MODE=optional",
        "HUNCH_SECRET_BUNDLES=aws-sm:/ok,aws-sm:/fail",
        "AWS_REGION=eu-north-1",
        "AWS_ACCESS_KEY_ID=test",
        "AWS_SECRET_ACCESS_KEY=secret",
        "JWT_SECRET=local",
        "",
      ].join("\n"),
    );
    const result = await loadRuntimeSecrets({
      envPath,
      logger: silentLogger,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          SecretId?: string;
        };
        if (body.SecretId === "/fail") {
          return new Response(JSON.stringify({ message: "boom" }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            SecretString: JSON.stringify({ JWT_SECRET: "remote" }),
          }),
          { status: 200 },
        );
      },
      now: new Date("2026-05-24T00:00:00.000Z"),
    });
    assert.equal(result.skipped, true);
    assert.equal(process.env.JWT_SECRET, "local");
  } finally {
    restoreEnv(envBefore);
  }
});

test("runtime secret controls override values from dotenv", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      [
        "HUNCH_SECRETS_MODE=off",
        "HUNCH_SECRET_BUNDLES=aws-sm:/from-file",
        "AWS_REGION=us-east-1",
        "JWT_SECRET=local",
        "",
      ].join("\n"),
    );
    process.env.HUNCH_SECRETS_MODE = "strict";
    process.env.HUNCH_SECRET_BUNDLES = "aws-sm:/from-runtime";
    process.env.AWS_REGION = "eu-north-1";
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    const result = await loadRuntimeSecrets({
      envPath,
      logger: silentLogger,
      fetchImpl: async (input) => {
        assert.equal(
          String(input),
          "https://secretsmanager.eu-north-1.amazonaws.com/",
        );
        return new Response(
          JSON.stringify({
            SecretString: JSON.stringify({ JWT_SECRET: "remote" }),
          }),
          { status: 200 },
        );
      },
      now: new Date("2026-05-24T00:00:00.000Z"),
    });
    assert.equal(result.mode, "strict");
    assert.deepEqual(result.bundles, ["/from-runtime"]);
    assert.equal(process.env.JWT_SECRET, "remote");
  } finally {
    restoreEnv(envBefore);
  }
});

test("strict mode loads bundle values over dotenv", async () => {
  const envBefore = snapshotEnv();
  try {
    const dir = tempDir();
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      [
        "HUNCH_SECRETS_MODE=strict",
        "HUNCH_SECRET_BUNDLES=aws-sm:/hunch/prod/shared",
        "AWS_REGION=eu-north-1",
        "AWS_ACCESS_KEY_ID=test",
        "AWS_SECRET_ACCESS_KEY=secret",
        "JWT_SECRET=local",
        "",
      ].join("\n"),
    );
    delete process.env.JWT_SECRET;
    const result = await loadRuntimeSecrets({
      envPath,
      logger: silentLogger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            SecretString: JSON.stringify({ JWT_SECRET: "remote" }),
          }),
          { status: 200 },
        ),
      now: new Date("2026-05-24T00:00:00.000Z"),
    });
    assert.equal(result.skipped, false);
    assert.deepEqual(result.keysLoaded, ["JWT_SECRET"]);
    assert.equal(process.env.JWT_SECRET, "remote");
  } finally {
    restoreEnv(envBefore);
  }
});

test("the API bundle provides Fortuna without requiring a local key", async () => {
  const before = snapshotEnv();
  try {
    delete process.env.FORTUNA_API_KEY;
    process.env.HUNCH_SECRETS_MODE = "strict";
    process.env.HUNCH_SECRET_BUNDLES = "aws-sm:/hunch/prod/api";
    process.env.HUNCH_SECRET_REQUIRED_KEYS = "";
    process.env.AWS_REGION = "eu-north-1";
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "test";
    const result = await loadRuntimeSecrets({
      envPath: path.join(tempDir(), ".env"),
      logger: silentLogger,
      fetchImpl: async () =>
        Response.json({
          SecretString: JSON.stringify({ FORTUNA_API_KEY: "fortuna-test" }),
        }),
    });
    assert.deepEqual(result.keysLoaded, ["FORTUNA_API_KEY"]);
    assert.equal(process.env.FORTUNA_API_KEY, "fortuna-test");
  } finally {
    restoreEnv(before);
  }
});

test("bundle builder writes only allowlisted secret keys", () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    [
      "DATABASE_URL=postgres://secret",
      "AGG_APP_ID=agg-app-id",
      "DFLOW_API_KEY=dflow-secret",
      "COINGECKO_API_KEY=coingecko-secret",
      "export FORTUNA_API_KEY=fortuna-test-export",
      "FORTUNA_API_KEY: fortuna-test-colon",
      "# export FORTUNA_API_KEY=fortuna-test-comment",
      "export FORTUNA_PUBLIC_FLAG=true",
      "FORTUNA_API_KEY=fortuna-test",
      "HUNCH_SIGNAL_BOT_ADMIN_USER_IDS=123,456",
      "HUNCH_SIGNAL_BOT_INTERNAL_API_TOKEN=internal-api-token",
      "HUNCH_SIGNAL_BOT_TOKEN=signal-bot-secret",
      "HUNCH_TELEGRAM_BOT_TOKEN=telegram-mini-app-secret",
      "JWT_SECRET=secret",
      "#JWT_SECRET=commented-secret",
      "LIMITLESS_WS_SESSION=limitless-ws-secret",
      "WORLD_API_KEY=world-fixture",
      "# POLYMARKET_BUILDER_API_SECRET=commented-builder-secret",
      "POLYMARKET_BUILDER_CODE=public-code",
      "POLYMARKET_RELAYER_PRIVATE_KEY=0xsecret",
      "NEXT_PUBLIC_POLYMARKET_RELAYER_SIGN_TOKEN=public-token",
      "NEXT_PUBLIC_ALCHEMY_BASE_URL=https://alchemy.example/v2?apiKey=public",
      "FEATURE_FLAG=true",
      "",
    ].join("\n"),
  );
  const outDir = path.join(dir, "out");
  const result = buildSecretBundles({
    envPath,
    outDir,
    profile: "prod",
    logger: silentLogger,
  });
  assert.deepEqual(result.bundles.shared.sort(), [
    "DATABASE_URL",
    "JWT_SECRET",
  ]);
  assert.equal(result.bundles.api.includes("DFLOW_API_KEY"), true);
  assert.equal(result.bundles.api.includes("COINGECKO_API_KEY"), true);
  assert.deepEqual(
    Object.keys(result.bundles).filter((name) =>
      result.bundles[name].includes("FORTUNA_API_KEY"),
    ),
    ["api"],
  );
  assert.equal(result.bundles.api.includes("HUNCH_TELEGRAM_BOT_TOKEN"), true);
  assert.equal(result.bundles.ops.includes("AGG_APP_ID"), true);
  assert.deepEqual(
    Object.keys(result.bundles).filter((name) =>
      result.bundles[name].includes("WORLD_API_KEY"),
    ),
    ["indexer-world"],
  );
  assert.equal(result.bundles["indexer-dflow"].includes("DFLOW_API_KEY"), true);
  assert.deepEqual(result.bundles["indexer-limitless"], [
    "LIMITLESS_WS_SESSION",
  ]);
  assert.deepEqual(result.bundles["polymarket-builder"], [
    "POLYMARKET_RELAYER_PRIVATE_KEY",
  ]);
  assert.deepEqual(result.bundles["signal-bot"].sort(), [
    "HUNCH_SIGNAL_BOT_ADMIN_USER_IDS",
    "HUNCH_SIGNAL_BOT_INTERNAL_API_TOKEN",
    "HUNCH_SIGNAL_BOT_TOKEN",
  ]);
  assert.deepEqual(result.bundles["social-media-worker"].sort(), [
    "DATABASE_URL",
    "HUNCH_SIGNAL_BOT_TOKEN",
  ]);
  const sanitized = fs.readFileSync(result.sanitizedEnvPath, "utf8");
  assert.equal(sanitized.includes("HUNCH_SIGNAL_BOT_ADMIN_USER_IDS="), false);
  assert.equal(
    sanitized.includes("HUNCH_SIGNAL_BOT_INTERNAL_API_TOKEN="),
    false,
  );
  assert.equal(sanitized.includes("HUNCH_SIGNAL_BOT_TOKEN="), false);
  assert.equal(sanitized.includes("HUNCH_TELEGRAM_BOT_TOKEN="), false);
  assert.equal(sanitized.includes("WORLD_API_KEY="), false);
  assert.equal(sanitized.includes("/indexer-world"), false);
  assert.equal(defaultBundleRefs().includes("/indexer-world"), false);
  assert.equal(sanitized.includes("JWT_SECRET="), false);
  assert.equal(sanitized.includes("#JWT_SECRET="), false);
  assert.equal(sanitized.includes("AGG_APP_ID="), false);
  assert.equal(sanitized.includes("DFLOW_API_KEY="), false);
  assert.equal(sanitized.includes("COINGECKO_API_KEY="), false);
  assert.equal(sanitized.includes("FORTUNA_API_KEY"), false);
  assert.equal(sanitized.includes("fortuna-test"), false);
  assert.equal(sanitized.includes("export FORTUNA_PUBLIC_FLAG=true"), true);
  assert.equal(sanitized.includes("LIMITLESS_WS_SESSION="), false);
  assert.equal(sanitized.includes("POLYMARKET_BUILDER_API_SECRET="), false);
  assert.equal(sanitized.includes("POLYMARKET_RELAYER_PRIVATE_KEY="), false);
  assert.equal(sanitized.includes("POLYMARKET_BUILDER_CODE=public-code"), true);
  assert.equal(
    sanitized.includes(
      "NEXT_PUBLIC_POLYMARKET_RELAYER_SIGN_TOKEN=public-token",
    ),
    true,
  );
  assert.equal(
    sanitized.includes(
      "NEXT_PUBLIC_ALCHEMY_BASE_URL=https://alchemy.example/v2?apiKey=public",
    ),
    true,
  );
});

test("bundle builder sanitized env switches secrets mode to optional", () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    [
      "HUNCH_SECRETS_MODE=off",
      "DATABASE_URL=postgres://secret",
      "FEATURE_FLAG=true",
      "",
    ].join("\n"),
  );
  const outDir = path.join(dir, "out");
  const result = buildSecretBundles({
    envPath,
    outDir,
    profile: "prod",
    logger: silentLogger,
  });
  const sanitized = fs.readFileSync(result.sanitizedEnvPath, "utf8");
  assert.equal(sanitized.includes("HUNCH_SECRETS_MODE=off"), false);
  assert.equal(sanitized.includes("HUNCH_SECRETS_MODE=optional"), true);
});

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

async function failFetch(): Promise<Response> {
  throw new Error("network disabled");
}

let failed = 0;
for (const entry of tests) {
  try {
    await entry.run();
    console.info(`ok - ${entry.name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${entry.name}`);
    console.error(error);
  }
}

if (failed > 0) process.exit(1);
