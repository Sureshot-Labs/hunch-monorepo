import type { preHandlerAsyncHookHandler } from "fastify";

/** Run after interactive admin authentication. Never grants a global admin permission. */
export function createHouseTraderOperatorGuard(
  configuredAdminIds: string | undefined,
): preHandlerAsyncHookHandler {
  const operatorIds = new Set(
    (configuredAdminIds ?? "")
      .split(",")
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean),
  );
  return async (request, reply) => {
    const actor = request.adminActor;
    if (actor?.kind !== "admin_account") {
      return reply.code(403).send({ error: "interactive_admin_required" });
    }
    if (
      actor.role !== "sadmin" &&
      !(actor.role === "admin" && operatorIds.has(actor.id.toLowerCase()))
    ) {
      return reply.code(403).send({ error: "admin_permission_required" });
    }
  };
}
