import type { FastifyInstance } from "fastify";
import { tx, type Pool } from "@hunch/infra";
import { z } from "zod";
import { createAdminMiddleware } from "../auth.js";
import { DEFAULT_CATEGORY_NAMES } from "../repos/meta-categories.js";
import { createHouseTraderOperatorGuard } from "../services/house-trader-admin-access.js";
import { houseWithdrawalRecipient } from "../services/house-trader-withdrawal.js";
import {
  readHouseContext,
  houseSaveSettingsSql,
} from "../services/house-trader-context.js";
import { billingReader } from "../services/openrouter-billing.js";
import {
  readHousePeriod,
  housePeriodView,
} from "../services/house-trader-period.js";
import {
  addHouseChats,
  houseChatRef,
  listHouseChats,
  resolveHouseChat,
} from "../services/house-trader-telegram.js";
import { TelegramBotApiClient } from "../services/signal-bot-telegram-client.js";
import { env } from "../env.js";
import {
  account,
  confirmHousePreview,
  requestHouseSetupCheck,
  recordHouseWorker,
  enqueue,
  houseAdminActivitySql,
  type Action,
} from "../services/house-trader-store.js";
import {
  houseTraderAmount,
  houseTraderDefault,
  houseTraderModels,
  houseTraderPolicy,
  type HouseTraderPolicy,
  usdRaw,
} from "../services/house-trader-policy.js";

function storedPolicy(
  policy: HouseTraderPolicy,
  memoryClearedAt?: string | null,
) {
  return {
    ...Object.fromEntries(
      Object.entries(policy).filter(
        ([k, v]) =>
          v !== null || (k !== "trailArmBps" && k !== "trailDrawdownBps"),
      ),
    ),
    ...(memoryClearedAt ? { memoryClearedAt } : {}),
  };
}
const operation = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("new_period"),
      revision: z.number().int().nonnegative(),
      requestId: z.string().uuid(),
      previous: z.string().uuid().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("clear_ai_memory"),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ kind: z.literal("create") }).strict(),
  z
    .object({
      kind: z.literal("save"),
      revision: z.number().int().nonnegative(),
      policy: houseTraderPolicy,
    })
    .strict(),
  z
    .object({
      kind: z.literal("start"),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ kind: z.literal("pause") }).strict(),
  z.object({ kind: z.literal("retry_wallet_setup") }).strict(),
  z
    .object({
      kind: z.literal("sell"),
      positionId: z.string().uuid(),
      shares: houseTraderAmount,
      requestId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("withdraw"),
      amount: houseTraderAmount,
      recipient: z.string().trim().length(42),
      requestId: z.string().uuid(),
    })
    .strict(),
  z
    .object({ kind: z.literal("confirm"), actionId: z.string().uuid() })
    .strict(),
]);

export function registerAdminHouseTrader(app: FastifyInstance, pool: Pool) {
  const houseOperator = [
    createAdminMiddleware({
      allowLegacyFallback: false,
      minAdminRole: "admin",
    }),
    createHouseTraderOperatorGuard(
      process.env.HUNCH_HOUSE_TRADER_OPERATOR_ADMIN_IDS,
    ),
  ];
  const path = "/admin/house-trader";
  const billing = billingReader();
  const tgPath = path + "/telegram";
  let botName: { until: number; name: Promise<string | null> } | undefined;
  app.get(tgPath, { preHandler: houseOperator }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (env.telegramBotToken && (!botName || botName.until < Date.now()))
      botName = {
        until: Date.now() + 60_000,
        name: new TelegramBotApiClient(env.telegramBotToken).getMe().then(
          (b) => b.username ?? null,
          () => null,
        ),
      };
    return {
      configured: Boolean(env.telegramBotToken),
      botUsername: (await botName?.name) ?? null,
      destinations: (await listHouseChats(pool)).rows,
    };
  });
  const tgOp = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("preview"),
        refs: z.array(z.string().trim().min(1).max(200)).min(1).max(12),
      })
      .strict(),
    z
      .object({
        kind: z.literal("add"),
        refs: z.array(z.string().trim().min(1).max(200)).min(1).max(12),
        confirmedIds: z
          .array(z.string().regex(/^-?[1-9]\d{0,15}$/))
          .min(1)
          .max(12),
      })
      .strict(),
    z
      .object({
        kind: z.literal("remove"),
        id: z.string().regex(/^-?[1-9]\d{0,15}$/),
      })
      .strict(),
  ]);
  app.post(tgPath, { preHandler: houseOperator }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = tgOp.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "invalid_destinations" });
    const op = parsed.data;
    if (op.kind === "remove") {
      await pool.query(
        "delete from house_telegram_destinations where chat_id=$1",
        [op.id],
      );
      return { ok: true };
    }
    if (!env.telegramBotToken)
      return reply.code(503).send({ error: "telegram_bot_not_configured" });
    if (
      !(await pool.query("select 1 from house_trader_account where singleton"))
        .rowCount
    )
      return reply.code(409).send({ error: "create_trader_first" });
    if (op.refs.some((x) => !houseChatRef(x)))
      return reply
        .code(400)
        .send({ error: "use_group_username_link_or_numeric_chat_id" });
    const chats = await Promise.all(
      op.refs.map((x) => resolveHouseChat(env.telegramBotToken, x)),
    );
    if (chats.some((x) => !x))
      return reply.code(422).send({
        error: "chat_not_accessible",
        unresolved: op.refs.filter((_, i) => !chats[i]),
      });
    const resolved = chats.flatMap((x) => (x ? [x] : []));
    if (op.kind === "preview") return { chats: resolved };
    if (
      op.confirmedIds.length !== resolved.length ||
      resolved.some((x, i) => x.id !== op.confirmedIds[i])
    )
      return reply
        .code(409)
        .send({ error: "destination_changed_preview_again" });
    if (!(await addHouseChats(pool, resolved)))
      return reply.code(400).send({ error: "maximum_12_destinations" });
    return { ok: true };
  });
  app.get(
    "/admin/openrouter/balances",
    {
      preHandler: createAdminMiddleware({
        allowLegacyFallback: false,
        requiredAdminPermission: "admin:manage",
      }),
    },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      const dedicated = Boolean(env.houseOpenRouterKey);
      const [shared, house] = await Promise.all([
        billing("shared", env.openRouterKey),
        dedicated ? billing("dedicated", env.houseOpenRouterKey) : null,
      ]);
      return {
        shared,
        house: house ?? shared,
        houseKeySource: dedicated ? "dedicated" : "shared",
      };
    },
  );
  app.get(path, { preHandler: houseOperator }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const data = await account(pool);
    const actions = data
      ? (await pool.query(houseAdminActivitySql, [data.user_id])).rows
      : [];
    return {
      account: data && {
        ...data,
        settings: data.settings
          ? Object.fromEntries(
              Object.entries(data.settings).filter(
                ([key]) => key !== "memoryClearedAt",
              ),
            )
          : null,
      },
      aiContext: data ? await readHouseContext(pool, data) : null,
      defaults: houseTraderDefault,
      performancePeriod: data
        ? housePeriodView(
            readHousePeriod(data.worker_status.performancePeriod),
            data.snapshot,
          )
        : null,
      modelOptions: houseTraderModels,
      categoryOptions: DEFAULT_CATEGORY_NAMES,
      actions,
    };
  });
  app.post(path, { preHandler: houseOperator }, async (request, reply) => {
    const parsed = operation.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "invalid_house_trader_request" });
    if (request.adminActor?.kind !== "admin_account")
      return reply.code(403).send({ error: "interactive_admin_required" });
    const adminId = request.adminActor.id;
    const input = parsed.data;
    const result = await tx(pool, async (db) => {
      if (input.kind === "create") {
        await db.query("select pg_advisory_xact_lock(1363429701)");
        if (await account(db)) return { ok: true };
        const user = (
          await db.query<{ id: string }>(
            "insert into users(display_name,is_active) values('Hunch House Trader',false) returning id",
          )
        ).rows[0];
        const created = (
          await db.query(
            "insert into house_trader_account(user_id) values($1) returning *,cursor_at::text",
            [user.id],
          )
        ).rows[0];
        await enqueue(db, created, {
          key: "setup",
          kind: "setup",
          request: { adminId },
        });
        return { ok: true };
      }
      const current = await account(db, true);
      if (!current) return { error: "create_trader_first" };
      switch (input.kind) {
        case "new_period": {
          const previous = readHousePeriod(
            current.worker_status.performancePeriod,
          );
          if (previous?.id === input.requestId) return { ok: true };
          if (
            (previous?.id ?? null) !== input.previous ||
            current.revision !== input.revision
          )
            return { error: "refresh_strategy" };
          if (!current.settings) return { error: "save_strategy_first" };
          const at = new Date().toISOString();
          await db.query(houseSaveSettingsSql, [
            storedPolicy(current.settings, at),
            0,
          ]);
          await recordHouseWorker(db, current.user_id, {
            performancePeriod: { id: input.requestId, requestedAt: at },
          });
          return { ok: true };
        }
        case "clear_ai_memory":
        case "save": {
          if (current.revision !== input.revision)
            return { error: "refresh_strategy" };
          const settings =
            input.kind === "save" ? input.policy : current.settings;
          if (!settings) return { error: "save_strategy_first" };
          const memoryClearedAt =
            input.kind === "clear_ai_memory"
              ? new Date().toISOString()
              : current.settings?.memoryClearedAt;
          await db.query(houseSaveSettingsSql, [
            storedPolicy(settings, memoryClearedAt),
            input.kind === "save" ? 1 : 0,
          ]);
          return { ok: true };
        }
        case "start":
          if (
            !current.deposit_wallet ||
            !current.settings ||
            input.revision !== current.revision
          )
            return { error: "trader_not_ready" };
          if (!current.active) {
            if (!(await requestHouseSetupCheck(db, current, adminId)))
              return { error: "wallet_setup_retry_not_available" };
            await db.query(
              `update house_trader_account set active=true,revision=revision+1,
               cursor_at=clock_timestamp(),cursor_id='ffffffff-ffff-ffff-ffff-ffffffffffff' where singleton`,
            );
          }
          return { ok: true };
        case "pause":
          if (current.active)
            await db.query(
              "update house_trader_account set active=false,revision=revision+1 where singleton",
            );
          return { ok: true };
        case "retry_wallet_setup": {
          return (await requestHouseSetupCheck(db, current, adminId))
            ? { ok: true }
            : { error: "wallet_setup_retry_not_available" };
        }
        case "confirm":
          return confirmHousePreview(
            db,
            current.user_id,
            input.actionId,
            adminId,
          );
        case "sell":
        case "withdraw": {
          if (!current.deposit_wallet) return { error: "trader_not_ready" };
          const recipient =
            input.kind === "withdraw"
              ? houseWithdrawalRecipient(input.recipient, [
                  current.controller,
                  current.deposit_wallet,
                ])
              : null;
          if (input.kind === "withdraw" && !recipient)
            return { error: "invalid_polygon_withdrawal_recipient" };
          const key = `admin:${input.requestId}`;
          const prior = (
            await db.query<Action>(
              "select * from house_trader_actions where account_user_id=$1 and action_key=$2",
              [current.user_id, key],
            )
          ).rows[0];
          if (prior) {
            if (
              prior.kind !== input.kind ||
              (input.kind === "withdraw" &&
                (prior.request.recipient !== recipient ||
                  usdRaw(String(prior.request.amount)) !==
                    usdRaw(input.amount))) ||
              (input.kind === "sell" &&
                (prior.request.positionId !== input.positionId ||
                  usdRaw(String(prior.request.shares)) !==
                    usdRaw(input.shares)))
            )
              return { error: "request_id_already_used" };
            return { id: prior.id };
          }
          const position =
            input.kind === "sell"
              ? (
                  await db.query<Action>(
                    `select * from house_trader_actions where account_user_id=$1 and id=$2 and kind='buy'
               and state='filled'`,
                    [current.user_id, input.positionId],
                  )
                ).rows[0]
              : null;
          if (
            input.kind === "sell" &&
            (!position?.market_id ||
              !position.token_id ||
              !position.outcome ||
              !position.event_id)
          )
            return { error: "position_not_found" };
          const job = await enqueue(db, current, {
            key,
            kind: input.kind,
            ...(position?.market_id &&
            position.token_id &&
            position.outcome &&
            position.event_id
              ? {
                  market: position.market_id,
                  event: position.event_id,
                  token: position.token_id,
                  outcome: position.outcome,
                }
              : {}),
            request:
              input.kind === "sell"
                ? {
                    adminId,
                    shares: input.shares,
                    positionId: input.positionId,
                  }
                : { adminId, amount: input.amount, recipient },
          });
          return { id: job?.id };
        }
      }
    });
    return "error" in result && result.error
      ? reply.code(409).send(result)
      : result;
  });
}
