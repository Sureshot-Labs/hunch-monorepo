import assert from "node:assert/strict";
import Fastify from "fastify";
import type { AdminActor } from "./services/admin-auth.js";
import { createHouseTraderOperatorGuard } from "./services/house-trader-admin-access.js";

const operatorId = "abcdef00-0000-4000-8000-000000000001";
const unrelatedId = "abcdef00-0000-4000-8000-000000000002";
const app = Fastify();
let actor: AdminActor | undefined;
let executed = 0;
const respond = async () => ({ executed: ++executed });
app.addHook("preHandler", async (request) => {
  // Stand in for a validated admin session, not a caller-controlled header.
  request.adminActor = actor;
});
const delegated = createHouseTraderOperatorGuard(
  ` , ${operatorId.toUpperCase()}, `,
);
app.get("/bot", { preHandler: delegated }, respond);
app.post("/bot", { preHandler: delegated }, respond);
app.post(
  "/bot-without-delegates",
  { preHandler: createHouseTraderOperatorGuard(undefined) },
  respond,
);

try {
  for (const [principal, expected] of [
    [undefined, 403],
    [{ kind: "legacy_user", id: operatorId, role: "admin" }, 403],
    [{ kind: "admin_account", id: operatorId, role: "viewer" }, 403],
    [{ kind: "admin_account", id: unrelatedId, role: "admin" }, 403],
    [{ kind: "admin_account", id: operatorId, role: "admin" }, 200],
    [{ kind: "admin_account", id: unrelatedId, role: "sadmin" }, 200],
  ] as const satisfies readonly (readonly [AdminActor | undefined, number])[]) {
    actor = principal;
    for (const method of ["GET", "POST"] as const) {
      const before = executed;
      const result = await app.inject({
        method,
        url: "/bot",
        headers: { "x-admin-id": operatorId },
      });
      assert.equal(result.statusCode, expected);
      assert.equal(executed, before + (expected === 200 ? 1 : 0));
    }
  }
  actor = { kind: "admin_account", id: operatorId, role: "admin" };
  assert.equal(
    (await app.inject({ method: "POST", url: "/bot-without-delegates" }))
      .statusCode,
    403,
  );
  actor = { kind: "admin_account", id: unrelatedId, role: "sadmin" };
  assert.equal(
    (await app.inject({ method: "POST", url: "/bot-without-delegates" }))
      .statusCode,
    200,
  );
} finally {
  await app.close();
}

console.log("[house-trader-admin-access-tests] passed");
