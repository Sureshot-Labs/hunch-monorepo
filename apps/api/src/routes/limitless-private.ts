import type { FastifyPluginAsync, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { ethers } from "ethers";
import { AuthService, createAuthMiddleware } from "../auth.js";
import { pool } from "../db.js";
import { getRedis } from "../redis.js";
import { normalizeLimitlessRawTokenId } from "../lib/limitless-token.js";
import { canonicalMarketTokenIdSql } from "../repos/canonical-market-token-sql.js";
import { readLimitlessDirectOrderJournal } from "../repos/orders-repo.js";
import {
  findLimitlessFundedRecoveryId,
  readLimitlessFundedOrderStatus,
} from "../funding/persistence/funding-trade-attempt-repository.js";
import {
  isLimitlessPartnerHmacConfigured,
  type LimitlessRequestAuthInputs,
} from "../services/limitless-client.js";
import {
  buildLimitlessRequestAuthInputs,
  isLimitlessAuthUnavailable,
  loadLimitlessProfileForWallet,
  resolveLimitlessAuthContext,
  verifyLimitlessAuthContext,
} from "../services/limitless-auth.js";
import {
  buildLimitlessRedemptionPlanRoute,
  cancelAllLimitlessOrdersRoute,
  cancelLimitlessOrderRoute,
  cancelLimitlessOrdersBatchRoute,
  connectLimitlessPartnerAccountRoute,
  broadcastLimitlessAmmTelegramAppHandoffTrade,
  claimLimitlessAmmFundingTrade,
  fetchLimitlessAccountRoute,
  fetchLimitlessMarketExchangeRoute,
  fetchLimitlessLegacySellStatusRoute,
  fetchLimitlessOpenOrdersRoute,
  fetchLimitlessOrderRoute,
  fetchLimitlessRedemptionStatusRoute,
  fetchLimitlessSigningMessageRoute,
  quoteLimitlessAmmRoute,
  recordLimitlessAmmOrder,
  recordLimitlessAmmFundingTradeOutcome,
  resolveLimitlessEmbeddedOrderSigningContext,
  startLimitlessAmmFundingTrade,
  submitLimitlessClientSignedOrder,
  syncLimitlessOpenOrdersRoute,
  syncLimitlessOrderHistoryRoute,
} from "../services/limitless-trading-execution-service.js";
import { assertLimitlessSigningFee } from "../services/limitless-clob-fees.js";
import { verifyLimitlessExchangeAllowance } from "../services/limitless-clob-fee-runtime.js";
import {
  enforceLimitlessCollateralBuyCheck,
  inspectLimitlessCollateralBuy,
  limitlessEmbeddedFokBuyPrincipal,
  limitlessUsdToRaw,
  type LimitlessCollateralBuyCheck,
} from "../services/limitless-collateral-buy.js";
import {
  buildEmbeddedLimitlessOrderTypedData,
  type LimitlessEmbeddedOrderPayload,
} from "../services/limitless-trading-service.js";
import {
  buildEmbeddedPersonalSignRequest,
  createEmbeddedPrivyWalletRpcRequest,
  executePreparedPrivySignatureRequest,
  findEmbeddedAuthorizationSignature,
  resolveEmbeddedPrivyWalletContext,
  type EmbeddedPrivyAuthorizationRequest,
} from "../services/embedded-privy.js";
import {
  buildEmbeddedExecutionSingleFlightKey,
  getEmbeddedExecutionSingleFlightPromise,
  runEmbeddedExecutionSingleFlight,
} from "../services/embedded-execution-singleflight.js";
import {
  embeddedLimitlessConnectFailure,
  observeEmbeddedLimitlessConnect,
} from "../services/limitless-connect-diagnostics.js";
import {
  limitlessAuthLoginBodySchema,
  limitlessAccountQuerySchema,
  limitlessAmmQuoteQuerySchema,
  limitlessAmmFundingClaimBodySchema,
  limitlessAmmFundingOutcomeBodySchema,
  limitlessAmmFundingStartBodySchema,
  limitlessAmmHandoffBroadcastBodySchema,
  limitlessAmmHandoffBroadcastErrorResponseSchema,
  limitlessAmmHandoffBroadcastResponseSchema,
  limitlessAmmOrderBodySchema,
  limitlessCancelBatchBodySchema,
  limitlessClobQuoteQuerySchema,
  limitlessEmbeddedEnsureReadyBodySchema,
  limitlessEmbeddedEnsureReadyExecuteBodySchema,
  limitlessEmbeddedSignOrderExecuteBodySchema,
  limitlessEmbeddedSignOrderPrepareBodySchema,
  limitlessFundedRecoveryParamsSchema,
  limitlessHistoryQuerySchema,
  limitlessMarketExchangeErrorSchema,
  limitlessMarketExchangeQuerySchema,
  limitlessMarketExchangeResponseSchema,
  limitlessOpenOrdersQuerySchema,
  limitlessOrderBodySchema,
  limitlessOrderIdParamsSchema,
  limitlessOrderStatusQuerySchema,
  limitlessRedemptionPlanQuerySchema,
  limitlessRedemptionQuerySchema,
  limitlessSlugParamsSchema,
} from "../schemas/limitless-private.js";
import { quoteLimitlessClobMarket } from "../services/limitless-clob-quote.js";
import { matchesTelegramAppHandoffV2CurrentScope } from "../services/telegram-bot-trading.js";

function normalizeAddress(value: string): string {
  return value.trim().toLowerCase();
}

function toChecksumAddress(value: string): string | null {
  try {
    return ethers.getAddress(value.trim());
  } catch {
    return null;
  }
}

function mapLimitlessUpstreamStatus(status: number): number {
  if (status === 401 || status === 403) return 400;
  if (status >= 400 && status < 500) return status;
  return 502;
}

function buildEmbeddedLimitlessOrderRequest(inputs: {
  context: Awaited<ReturnType<typeof resolveEmbeddedPrivyWalletContext>>;
  payload: LimitlessEmbeddedOrderPayload;
  exchangeAddress: string;
}): EmbeddedPrivyAuthorizationRequest {
  const typedData = buildEmbeddedLimitlessOrderTypedData({
    signer: inputs.context.signer,
    payload: inputs.payload,
    exchangeAddress: inputs.exchangeAddress,
  });
  return createEmbeddedPrivyWalletRpcRequest({
    id: "limitless-order-signature",
    label: "Limitless order signature",
    walletId: inputs.context.walletId,
    body: {
      method: "eth_signTypedData_v4",
      params: {
        typed_data: {
          primary_type: typedData.primaryType,
          domain: typedData.domain,
          types: typedData.types,
          message: typedData.message,
        },
      },
    },
  });
}

async function prepareEmbeddedLimitlessOrderSigningRequest(inputs: {
  userId: string;
  context: Awaited<ReturnType<typeof resolveEmbeddedPrivyWalletContext>>;
  marketSlug: string;
  requestAuth: LimitlessRequestAuthInputs;
  payload: LimitlessEmbeddedOrderPayload;
  exchangeAddress?: string | null;
  requireStandardFeeReserve?: boolean;
}): Promise<{
  exchangeAddress: string;
  request: EmbeddedPrivyAuthorizationRequest;
  collateralBuy: LimitlessCollateralBuyCheck | null;
}> {
  const providedExchangeAddress = inputs.exchangeAddress?.trim() ?? "";
  const resolvedExchangeAddress = providedExchangeAddress
    ? toChecksumAddress(providedExchangeAddress)
    : null;
  if (providedExchangeAddress && !resolvedExchangeAddress) {
    throw new Error("Embedded Limitless exchange address is invalid.");
  }
  const market = await resolveLimitlessEmbeddedOrderSigningContext({
    marketSlug: inputs.marketSlug,
    pool,
    requestAuth: inputs.requestAuth,
    payload: inputs.payload,
  });
  if (market.feePolicy.mode === "collateral") {
    assertLimitlessSigningFee(
      market.feePolicy,
      Number(inputs.payload.feeRateBps ?? 0),
    );
    if (
      resolvedExchangeAddress &&
      resolvedExchangeAddress !== market.exchangeAddress
    ) {
      throw new Error(
        "Embedded Limitless exchange address changed; refresh the order.",
      );
    }
  }
  const exchangeAddress = resolvedExchangeAddress ?? market.exchangeAddress;
  const request = buildEmbeddedLimitlessOrderRequest({
    context: inputs.context,
    payload: inputs.payload,
    exchangeAddress,
  });
  const principal = limitlessEmbeddedFokBuyPrincipal(inputs.payload);
  const collateralBuy =
    market.feePolicy.mode === "collateral" && principal !== null
      ? await inspectLimitlessCollateralBuy({
          db: pool,
          userId: inputs.userId,
          signer: inputs.context.signer,
          principal,
          marketSlug: inputs.marketSlug,
          marketPayload: market.marketPayload,
        })
      : null;
  const failure = enforceLimitlessCollateralBuyCheck(
    collateralBuy,
    inputs.requireStandardFeeReserve === true,
  );
  if (failure)
    throw Object.assign(new Error(failure.payload.error), {
      responseStatus: failure.statusCode,
      responsePayload: failure.payload,
    });
  if (principal !== null)
    await verifyLimitlessExchangeAllowance({
      policy: market.feePolicy,
      owner: inputs.context.signer,
      exchangeAddress: market.exchangeAddress,
      principal,
    });

  return {
    exchangeAddress,
    request,
    collateralBuy,
  };
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function isEvmWallet(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

export const limitlessPrivateRoutes: FastifyPluginAsync = async (app) => {
  const z = app.withTypeProvider<ZodTypeProvider>();

  const sendLimitlessUnavailable = (reply: FastifyReply) => {
    reply.code(503);
    return reply.send({ error: "Limitless is temporarily unavailable." });
  };

  z.get(
    "/clob/quote",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessClobQuoteQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const query = request.query;
      const { rows } = await pool.query<{
        token_no: string | null;
        token_yes: string | null;
      }>(
        `
          select
            ${canonicalMarketTokenIdSql("m", "YES")} as token_yes,
            ${canonicalMarketTokenIdSql("m", "NO")} as token_no
          from unified_markets m
          where m.venue = 'limitless'
            and m.slug = $1
          limit 1
        `,
        [query.slug],
      );
      const market = rows[0];
      const requestedTokenId = normalizeLimitlessRawTokenId(query.tokenId);
      const allowed = new Set(
        [market?.token_yes, market?.token_no]
          .filter((tokenId): tokenId is string => Boolean(tokenId))
          .map(normalizeLimitlessRawTokenId)
          .filter((tokenId): tokenId is string => tokenId != null),
      );
      if (!market || !requestedTokenId || !allowed.has(requestedTokenId)) {
        reply.code(400);
        return reply.send({ error: "tokenId does not belong to slug" });
      }

      const readCollateral =
        query.checkCollateral === true &&
        query.side === "BUY" &&
        query.amountUsd !== undefined;
      const signer = request.walletAddress;
      const principal =
        readCollateral && query.amountUsd !== undefined
          ? limitlessUsdToRaw(query.amountUsd)
          : null;
      if (
        readCollateral &&
        (!signer || !isEvmWallet(signer) || principal === null)
      )
        return reply.code(400).send({
          error:
            "Select a Limitless wallet and a USDC amount with up to 6 decimals.",
        });
      if (readCollateral) reply.header("Cache-Control", "private, no-store");
      const [quote, collateralBuy] = await Promise.all([
        quoteLimitlessClobMarket({
          amountShares: query.amountShares,
          amountUsd: query.amountUsd,
          side: query.side,
          slug: query.slug,
          tokenId: requestedTokenId,
        }),
        principal !== null && signer
          ? inspectLimitlessCollateralBuy({
              db: pool,
              userId: user.id,
              signer,
              principal,
              marketSlug: query.slug,
            })
          : null,
      ]);
      return reply.send({
        ...quote,
        ...(readCollateral ? { collateralBuy } : {}),
      });
    },
  );

  const requireLimitlessPartnerAuth = async (inputs: {
    reply: FastifyReply;
    userId: string;
    walletAddress: string;
  }) => {
    if (!isLimitlessPartnerHmacConfigured()) {
      sendLimitlessUnavailable(inputs.reply);
      return null;
    }

    const creds = await AuthService.getVenueCredentials(
      inputs.userId,
      "limitless",
      inputs.walletAddress,
    );
    const authContext = await resolveLimitlessAuthContext(
      inputs.userId,
      inputs.walletAddress,
    );

    if (!authContext || !creds) {
      inputs.reply.code(400);
      inputs.reply.send({
        error: "Connect Limitless for this wallet first.",
      });
      return null;
    }

    const verification = await verifyLimitlessAuthContext({
      authContext,
      walletAddress: inputs.walletAddress,
    });
    if (!verification.ok) {
      inputs.reply.code(mapLimitlessUpstreamStatus(verification.status));
      inputs.reply.send({
        error:
          verification.message ??
          "Limitless connection is invalid for the selected wallet.",
        status: verification.status,
        payload: verification.payload,
      });
      return null;
    }

    const profile = await loadLimitlessProfileForWallet({
      walletAddress: inputs.walletAddress,
      authContext,
      additionalData: creds.additionalData ?? null,
      baseProfile: verification.profile,
    });

    if (!profile?.id) {
      inputs.reply.code(400);
      inputs.reply.send({
        error: "Limitless profile mapping is missing for this wallet.",
      });
      return null;
    }

    return {
      creds,
      authContext,
      profile,
      requestAuth: buildLimitlessRequestAuthInputs(authContext),
    };
  };

  /**
   * GET /auth/signing-message
   */
  z.get(
    "/auth/signing-message",
    { preHandler: createAuthMiddleware() },
    async (request, reply) => {
      if (!request.user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await fetchLimitlessSigningMessageRoute();
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * POST /auth/login
   */
  z.post(
    "/auth/login",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessAuthLoginBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Limitless login requires an EVM wallet address",
        });
      }

      const body = request.body;

      const headerAccount = getHeaderValue(request.headers, "x-account");
      const headerMessage = getHeaderValue(
        request.headers,
        "x-signing-message",
      );
      const headerSignature = getHeaderValue(request.headers, "x-signature");

      const account = headerAccount ?? body.account;
      const signingMessage = headerMessage ?? body.signingMessage;
      const signature = headerSignature ?? body.signature;

      if (!account || !signingMessage || !signature) {
        reply.code(400);
        return reply.send({
          error: "Missing x-account, x-signing-message, or x-signature",
        });
      }

      if (normalizeAddress(account) !== normalizeAddress(signer)) {
        reply.code(400);
        return reply.send({
          error: "x-account must match the selected wallet",
        });
      }

      const clientType = body.client ?? "eoa";
      if (!isLimitlessPartnerHmacConfigured()) {
        return sendLimitlessUnavailable(reply);
      }

      const result = await connectLimitlessPartnerAccountRoute({
        pool,
        log: app.log,
        userId: user.id,
        signer,
        account,
        signingMessage,
        signature,
        clientType,
      });

      if (!result.ok) {
        reply.code(result.httpStatus);
        return reply.send({
          error: result.error,
          ...(result.status != null ? { status: result.status } : {}),
          ...(result.payload !== undefined ? { payload: result.payload } : {}),
        });
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result);
    },
  );

  z.post(
    "/embedded/ensure-ready/prepare",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessEmbeddedEnsureReadyBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Embedded Limitless automation requires an EVM wallet address",
        });
      }
      if (!isLimitlessPartnerHmacConfigured()) {
        return sendLimitlessUnavailable(reply);
      }

      try {
        const context = await resolveEmbeddedPrivyWalletContext({
          user,
          signer,
          venueLabel: "Limitless",
        });
        const creds = await AuthService.getVenueCredentials(
          user.id,
          "limitless",
          signer,
        );
        const authContext = await resolveLimitlessAuthContext(user.id, signer);
        let connected = false;
        if (creds && authContext) {
          const verification = await verifyLimitlessAuthContext({
            authContext,
            walletAddress: signer,
          });
          if (!verification.ok && isLimitlessAuthUnavailable(verification)) {
            reply.code(503);
            return reply.send({
              error:
                verification.message ??
                "Limitless connection could not be checked. Try again.",
              code: "limitless_auth_status_unavailable",
            });
          }
          connected = verification.ok;
        }

        if (connected) {
          reply.header("Content-Type", "application/json; charset=utf-8");
          return reply.send({
            ok: true,
            signer: context.signer,
            connected: true,
            requests: [],
          });
        }

        const signingMessageResult = await fetchLimitlessSigningMessageRoute();
        if (!signingMessageResult.ok) {
          reply.code(signingMessageResult.statusCode);
          return reply.send(signingMessageResult.payload);
        }
        const signingMessage =
          typeof signingMessageResult.payload.message === "string"
            ? signingMessageResult.payload.message
            : null;
        if (!signingMessage) {
          reply.code(502);
          return reply.send({
            error: "Limitless signing message invalid",
            payload: signingMessageResult.payload,
          });
        }

        const requests: EmbeddedPrivyAuthorizationRequest[] = [
          buildEmbeddedPersonalSignRequest({
            context,
            id: "limitless-connect",
            label: "Limitless connect",
            message: signingMessage,
          }),
        ];

        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send({
          ok: true,
          signer: context.signer,
          connected: false,
          signingMessage,
          requests,
        });
      } catch (error) {
        app.log.error(
          { error, userId: user.id, signer },
          "Failed to prepare embedded Limitless readiness",
        );
        reply.code(500);
        return reply.send({
          error:
            error instanceof Error
              ? error.message
              : "Embedded Limitless setup preparation failed",
        });
      }
    },
  );

  z.post(
    "/embedded/ensure-ready/execute",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessEmbeddedEnsureReadyExecuteBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Embedded Limitless automation requires an EVM wallet address",
        });
      }
      if (!isLimitlessPartnerHmacConfigured()) {
        return sendLimitlessUnavailable(reply);
      }

      try {
        const lockKey = normalizeAddress(signer);
        const singleFlightKey = buildEmbeddedExecutionSingleFlightKey(
          "limitless-private",
          "embedded-ensure-ready",
          lockKey,
        );
        const existingExecution =
          getEmbeddedExecutionSingleFlightPromise<Record<string, unknown>>(
            singleFlightKey,
          );
        if (existingExecution) {
          reply.header("Content-Type", "application/json; charset=utf-8");
          return reply.send(await existingExecution);
        }

        const result = await runEmbeddedExecutionSingleFlight({
          key: singleFlightKey,
          redis: await getRedis(),
          run: () =>
            observeEmbeddedLimitlessConnect(
              (stage) => request.log.info({ stage }, "Limitless Connect stage"),
              async (observeStage) => {
                observeStage("wallet_resolution");
                const context = await resolveEmbeddedPrivyWalletContext({
                  user,
                  signer,
                  venueLabel: "Limitless",
                });

                observeStage("authorization_validation");
                const connectRequest = buildEmbeddedPersonalSignRequest({
                  context,
                  id: "limitless-connect",
                  label: "Limitless connect",
                  message: request.body.signingMessage,
                });
                const authorizationSignature =
                  findEmbeddedAuthorizationSignature(
                    request.body.signedRequests,
                    connectRequest.id,
                  );
                observeStage("privy_personal_sign");
                const signature = await executePreparedPrivySignatureRequest({
                  request: connectRequest,
                  authorizationSignature,
                });

                const connectResult = await connectLimitlessPartnerAccountRoute(
                  {
                    pool,
                    observeStage,
                    userId: user.id,
                    signer,
                    account: context.signer,
                    signingMessage: request.body.signingMessage,
                    signature,
                    clientType: "eoa",
                  },
                );

                if (!connectResult.ok) {
                  throw Object.assign(new Error(connectResult.error), {
                    responseStatus: connectResult.httpStatus,
                    upstreamStatus:
                      connectResult.upstreamStatus ?? connectResult.status,
                    responsePayload: {
                      ...(connectResult.status != null
                        ? { status: connectResult.status }
                        : {}),
                      ...(connectResult.payload !== undefined
                        ? { payload: connectResult.payload }
                        : {}),
                    },
                  });
                }

                return {
                  ok: true,
                  signer: context.signer,
                  connected: true,
                  authMode: connectResult.authMode,
                  profile: connectResult.profile,
                };
              },
            ),
        });

        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send(result);
      } catch (error) {
        const failure = embeddedLimitlessConnectFailure(error);
        request.log.error(
          failure.diagnostics,
          "Failed to execute embedded Limitless readiness",
        );
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  z.post(
    "/embedded/sign-order/prepare",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        body: limitlessEmbeddedSignOrderPrepareBodySchema,
      },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Embedded Limitless automation requires an EVM wallet address",
        });
      }

      try {
        const partnerAuth = await requireLimitlessPartnerAuth({
          reply,
          userId: user.id,
          walletAddress: signer,
        });
        if (!partnerAuth) return;

        const context = await resolveEmbeddedPrivyWalletContext({
          user,
          signer,
          venueLabel: "Limitless",
        });
        const ownerId = partnerAuth.profile.id;
        if (ownerId == null) {
          throw new Error(
            "Limitless profile mapping is missing for this wallet.",
          );
        }
        const prepared = await prepareEmbeddedLimitlessOrderSigningRequest({
          userId: user.id,
          context,
          marketSlug: request.body.marketSlug,
          requestAuth: partnerAuth.requestAuth,
          payload: request.body.order as LimitlessEmbeddedOrderPayload,
          requireStandardFeeReserve: request.body.requireStandardFeeReserve,
        });
        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send({
          ok: true,
          exchangeAddress: prepared.exchangeAddress,
          request: prepared.request,
          ...(prepared.collateralBuy
            ? { collateralBuy: prepared.collateralBuy }
            : {}),
        });
      } catch (error) {
        const status =
          typeof (error as { responseStatus?: unknown })?.responseStatus ===
          "number"
            ? ((error as { responseStatus: number }).responseStatus ?? 400)
            : 400;
        reply.code(status);
        return reply.send({
          error:
            error instanceof Error
              ? error.message
              : "Failed to prepare Limitless order signature",
          ...(((error as { responsePayload?: unknown })?.responsePayload ??
            undefined) as Record<string, unknown> | undefined),
        });
      }
    },
  );

  z.post(
    "/embedded/sign-order",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessEmbeddedSignOrderExecuteBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Embedded Limitless automation requires an EVM wallet address",
        });
      }

      try {
        const partnerAuth = await requireLimitlessPartnerAuth({
          reply,
          userId: user.id,
          walletAddress: signer,
        });
        if (!partnerAuth) return;

        const context = await resolveEmbeddedPrivyWalletContext({
          user,
          signer,
          venueLabel: "Limitless",
        });
        const ownerId = partnerAuth.profile.id;
        if (ownerId == null) {
          throw new Error(
            "Limitless profile mapping is missing for this wallet.",
          );
        }
        const prepared = await prepareEmbeddedLimitlessOrderSigningRequest({
          userId: user.id,
          context,
          marketSlug: request.body.marketSlug,
          requestAuth: partnerAuth.requestAuth,
          payload: request.body.order as LimitlessEmbeddedOrderPayload,
          exchangeAddress: request.body.exchangeAddress,
          requireStandardFeeReserve: request.body.requireStandardFeeReserve,
        });
        const signature = await executePreparedPrivySignatureRequest({
          request: prepared.request,
          authorizationSignature: request.body.authorizationSignature ?? "",
        });
        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send({
          ok: true,
          signature,
          ...(prepared.collateralBuy
            ? { collateralBuy: prepared.collateralBuy }
            : {}),
        });
      } catch (error) {
        const status =
          typeof (error as { responseStatus?: unknown })?.responseStatus ===
          "number"
            ? ((error as { responseStatus: number }).responseStatus ?? 400)
            : 400;
        reply.code(status);
        return reply.send({
          error:
            error instanceof Error
              ? error.message
              : "Failed to sign Limitless order",
          ...(((error as { responsePayload?: unknown })?.responsePayload ??
            undefined) as Record<string, unknown> | undefined),
        });
      }
    },
  );

  /**
   * GET /auth/verify
   */
  z.get(
    "/auth/verify",
    { preHandler: createAuthMiddleware() },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const partnerAuth = await requireLimitlessPartnerAuth({
        reply,
        userId: user.id,
        walletAddress: signer,
      });
      if (!partnerAuth) return;

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send({
        ok: true,
        authMode: partnerAuth.authContext.authMode,
        account: partnerAuth.profile.account ?? signer,
        profile: partnerAuth.profile,
      });
    },
  );

  /**
   * POST /auth/logout
   */
  z.post(
    "/auth/logout",
    { preHandler: createAuthMiddleware() },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const deactivatedCount = await AuthService.deactivateVenueCredentials(
        user.id,
        "limitless",
        signer,
      );

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send({
        ok: true,
        disconnected: true,
        deactivatedCount,
        mode: "local_disconnect",
      });
    },
  );

  /**
   * GET /account
   * Returns a wallet-scoped Limitless account snapshot (Base on-chain reads).
   */
  z.get(
    "/account",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessAccountQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signerRaw = request.walletAddress;
      if (!user || !signerRaw) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      if (!isEvmWallet(signerRaw)) {
        reply.code(400);
        return reply.send({
          error: "Limitless account snapshot requires an EVM wallet address",
        });
      }

      const result = await fetchLimitlessAccountRoute({
        db: pool,
        query: request.query,
        userId: user.id,
        signerRaw,
        log: app.log,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * GET /amm/quote
   * Returns a Base-backed Limitless AMM quote without depending on wallet provider chain state.
   */
  z.get(
    "/amm/quote",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessAmmQuoteQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await quoteLimitlessAmmRoute({
        query: request.query,
        log: request.log,
        pool,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * GET /redemption/status
   * Returns payout readiness for one or more Limitless conditions.
   */
  z.get(
    "/redemption/status",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessRedemptionQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await fetchLimitlessRedemptionStatusRoute({
        query: request.query,
        userId: user.id,
        signer,
        log: app.log,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  z.get(
    "/redemption-plan",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessRedemptionPlanQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await buildLimitlessRedemptionPlanRoute({
        query: request.query,
        userId: user.id,
        signer,
        log: app.log,
        pool,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * POST /order
   */
  z.post(
    "/order",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessOrderBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Limitless order requires an EVM wallet address",
        });
      }

      const result = await submitLimitlessClientSignedOrder({
        assertTelegramAppHandoffV2Scope: async (sealed) => {
          return matchesTelegramAppHandoffV2CurrentScope({
            db: sealed.db,
            sealed,
          });
        },
        body: request.body,
        log: request.log,
        pool,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      if (result.statusCode) reply.code(result.statusCode);
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/amm/handoff-broadcast
   *
   * The client has already signed the exact AMM transaction.  The API validates
   * it against the sealed Telegram scope, records its deterministic hash, and
   * broadcasts those same bytes.  This is the only direct-handoff AMM send
   * boundary; `/orders/amm` remains a legacy receipt recorder.
   */
  z.post(
    "/orders/amm/handoff-broadcast",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        body: limitlessAmmHandoffBroadcastBodySchema,
        response: {
          200: limitlessAmmHandoffBroadcastResponseSchema,
          400: limitlessAmmHandoffBroadcastErrorResponseSchema,
          401: limitlessAmmHandoffBroadcastErrorResponseSchema,
          403: limitlessAmmHandoffBroadcastErrorResponseSchema,
          409: limitlessAmmHandoffBroadcastErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      const result = await broadcastLimitlessAmmTelegramAppHandoffTrade({
        assertTelegramAppHandoffV2Scope: async (sealed) => {
          return matchesTelegramAppHandoffV2CurrentScope({
            db: sealed.db,
            sealed,
          });
        },
        body: request.body,
        log: request.log,
        pool,
        signer,
        userId: user.id,
      });
      if (!result.ok) reply.code(result.statusCode);
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/amm/funding-claim
   * Claim a funding reservation before the browser can broadcast an AMM buy.
   */
  z.post(
    "/orders/amm/funding-claim",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessAmmFundingClaimBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      const result = await claimLimitlessAmmFundingTrade({
        assertTelegramAppHandoffV2Scope: async (sealed) =>
          matchesTelegramAppHandoffV2CurrentScope({
            db: sealed.db,
            sealed,
          }),
        body: request.body,
        pool,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
      }
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/amm/funding-start
   * Persist the browser broadcast boundary before requesting a wallet send.
   */
  z.post(
    "/orders/amm/funding-start",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessAmmFundingStartBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      const result = await startLimitlessAmmFundingTrade({
        attemptId: request.body.attemptId,
        claimToken: request.body.claimToken,
        fundingOperationId: request.body.fundingOperationId,
        fundingReservationId: request.body.fundingReservationId,
        pool,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
      }
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/amm/funding-outcome
   * Resolve a claimed browser attempt when local recording did not complete.
   */
  z.post(
    "/orders/amm/funding-outcome",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessAmmFundingOutcomeBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }
      const result = await recordLimitlessAmmFundingTradeOutcome({
        attemptId: request.body.attemptId,
        errorCode: request.body.errorCode,
        outcome: request.body.outcome,
        pool,
        txHash: request.body.txHash,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
      }
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/amm
   * Store on-chain AMM executions as filled orders for portfolio/position sync.
   */
  z.post(
    "/orders/amm",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessAmmOrderBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      if (!isEvmWallet(signer)) {
        reply.code(400);
        return reply.send({
          error: "Limitless AMM order requires an EVM wallet address",
        });
      }

      const result = await recordLimitlessAmmOrder({
        body: request.body,
        log: request.log,
        pool,
        fundingReservation:
          request.body.fundingOperationId && request.body.fundingReservationId
            ? {
                operationId: request.body.fundingOperationId,
                reservationId: request.body.fundingReservationId,
              }
            : null,
        fundingTradeAttemptId: request.body.fundingTradeAttemptId ?? null,
        settlementMode: "legacy_assume_filled",
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send({
        ok: result.payload.ok,
        orderId: result.payload.orderId,
        referralFirstTrade: result.payload.referralFirstTrade,
      });
    },
  );

  /**
   * POST /orders/sync
   * Fetch open orders from Limitless and upsert them into `orders`.
   */
  z.post(
    "/orders/sync",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessOpenOrdersQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await syncLimitlessOpenOrdersRoute({
        log: request.log,
        pool,
        query: request.query,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/history/sync
   * Fetch portfolio history from Limitless and upsert into `orders`.
   */
  z.post(
    "/orders/history/sync",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessHistoryQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await syncLimitlessOrderHistoryRoute({
        log: request.log,
        pool,
        query: request.query,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * GET /market/exchange
   * Resolve canonical exchange address for a market slug directly from Limitless.
   */
  z.get(
    "/market/exchange",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        querystring: limitlessMarketExchangeQuerySchema,
        response: {
          200: limitlessMarketExchangeResponseSchema,
          401: limitlessMarketExchangeErrorSchema,
          409: limitlessMarketExchangeErrorSchema,
          502: limitlessMarketExchangeErrorSchema,
          503: limitlessMarketExchangeErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await fetchLimitlessMarketExchangeRoute({
        log: request.log,
        query: request.query,
        signer,
        userId: user.id,
      });
      reply.header("Cache-Control", "private, no-store");
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  z.get(
    "/orders/funded-recovery/:reservationId/:orderStructHash",
    {
      preHandler: createAuthMiddleware({ touchSession: false }),
      schema: { params: limitlessFundedRecoveryParamsSchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer)
        return reply.code(401).send({ error: "Unauthorized" });
      const recoveryId = await findLimitlessFundedRecoveryId(pool, {
        userId: user.id,
        signer,
        ...request.params,
      });
      return reply.header("Cache-Control", "private, no-store").send({
        ok: true,
        recoveryId,
      });
    },
  );

  /**
   * GET /orders/:orderId
   */
  z.get(
    "/orders/:orderId",
    {
      preHandler: createAuthMiddleware(),
      schema: {
        params: limitlessOrderIdParamsSchema,
        querystring: limitlessOrderStatusQuerySchema,
      },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const { orderId } = request.params;
      if (request.query.legacySellTokenId) {
        const status = await fetchLimitlessLegacySellStatusRoute({
          pool,
          userId: user.id,
          signer,
          orderId,
          rawTokenId: request.query.legacySellTokenId,
          expectedMakerAmount: request.query.legacySellMakerAmount,
        });
        return reply.header("Cache-Control", "private, no-store").send(status);
      }
      const fundedAttempt =
        /^hunch-funded-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
          orderId,
        );
      if (fundedAttempt?.[1]) {
        const status = await readLimitlessFundedOrderStatus(pool, {
          userId: user.id,
          signer,
          attemptId: fundedAttempt[1],
        });
        reply.header("Cache-Control", "private, no-store");
        return reply.send({ ok: true, ...status });
      }
      if (/^hunch-direct-[0-9a-f]{32}$/.test(orderId)) {
        const journal = await readLimitlessDirectOrderJournal(
          pool,
          user.id,
          orderId,
          signer,
        );
        const recoveryState = !journal
          ? "missing"
          : journal.status === "no_fill"
            ? "no_fill"
            : journal.status === "failed"
              ? "failed"
              : journal.venue_order_id.startsWith("client:") ||
                  journal.status !== "filled"
                ? "pending"
                : "filled";
        reply.header("Cache-Control", "private, no-store");
        return reply.send({
          ok: true,
          recoveryState,
          ...(recoveryState === "filled" && journal
            ? { orderId: journal.venue_order_id }
            : {}),
        });
      }
      const result = await fetchLimitlessOrderRoute({
        orderId: request.params.orderId,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * DELETE /order/:orderId
   */
  z.delete(
    "/order/:orderId",
    {
      preHandler: createAuthMiddleware(),
      schema: { params: limitlessOrderIdParamsSchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await cancelLimitlessOrderRoute({
        orderId: request.params.orderId,
        pool,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * POST /orders/cancel-batch
   */
  z.post(
    "/orders/cancel-batch",
    {
      preHandler: createAuthMiddleware(),
      schema: { body: limitlessCancelBatchBodySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await cancelLimitlessOrdersBatchRoute({
        orderIds: request.body.orderIds,
        pool,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * DELETE /orders/all/:slug
   */
  z.delete(
    "/orders/all/:slug",
    {
      preHandler: createAuthMiddleware(),
      schema: { params: limitlessSlugParamsSchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await cancelAllLimitlessOrdersRoute({
        log: request.log,
        pool,
        signer,
        slug: request.params.slug,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );

  /**
   * GET /orders/open
   */
  z.get(
    "/orders/open",
    {
      preHandler: createAuthMiddleware(),
      schema: { querystring: limitlessOpenOrdersQuerySchema },
    },
    async (request, reply) => {
      const user = request.user;
      const signer = request.walletAddress;
      if (!user || !signer) {
        reply.code(401);
        return reply.send({ error: "Unauthorized" });
      }

      const result = await fetchLimitlessOpenOrdersRoute({
        query: request.query,
        signer,
        userId: user.id,
      });
      if (!result.ok) {
        reply.code(result.statusCode);
        return reply.send(result.payload);
      }

      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(result.payload);
    },
  );
};
