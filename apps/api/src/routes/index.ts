import type { FastifyInstance } from "fastify";
import { analyticsRoutes } from "./analytics.js";
import { accountValueRoutes } from "./account-value.js";
import { authRoutes } from "./auth.js";
import { bridgeRoutes } from "./bridge.js";
import { clustersRoutes } from "./clusters.js";
import { dflowPrivateRoutes } from "./dflow-private.js";
import type { WorldCore } from "../world/trade-core.js";
import { embeddedWalletRoutes } from "./embedded-wallets.js";
import { adminAuthRoutes } from "./admin-auth.js";
import { adminServicePrincipalRoutes } from "./admin-service-principals.js";
import { adminRoutes } from "./admin.js";
import { eventRoutes } from "./events.js";
import { executionsRoutes } from "./executions.js";
import { feesRoutes } from "./fees.js";
import { feedRoutes } from "./feed.js";
import { healthRoutes } from "./health.js";
import { hunchesRoutes } from "./hunches.js";
import { socialRoutes } from "./social.js";
import { socialAssetsRoutes } from "./social-assets.js";
import { onboardingRoutes } from "./onboarding.js";
import { holdersRoutes } from "./holders.js";
import { marketRoutes } from "./markets.js";
import { marketMapRoutes } from "./market-map.js";
import { metaRoutes } from "./meta.js";
import { metricsRoutes } from "./metrics.js";
import { notificationsRoutes } from "./notifications.js";
import { nativeNotificationsRoutes } from "./native-notifications.js";
import { ordersRoutes } from "./orders.js";
import { positionsRoutes } from "./positions.js";
import { positionActionRoutes } from "./position-actions.js";
import { pricesSseRoutes } from "./prices-sse.js";
import { privyWebhookRoutes } from "./privy-webhooks.js";
import { fundingRelayWebhookRoutes } from "./funding-relay-webhook.js";
import { fundingRoutes } from "./funding.js";
import { tradesRoutes } from "./trades.js";
import { limitlessPrivateRoutes } from "./limitless-private.js";
import { polymarketPrivateRoutes } from "./polymarket-private.js";
import { polymarketProxyRoutes } from "./polymarket-proxy.js";
import { rewardsRoutes } from "./rewards.js";
import { signalsRoutes } from "./signals.js";
import { sharesRoutes } from "./shares.js";
import { solanaRoutes } from "./solana.js";
import { specialRoutes } from "./special.js";
import { telegramRoutes } from "./telegram.js";
import { createTelegramBotTradingRoutes } from "./telegram-bot-trading.js";
import { tradePolicyRoutes } from "./trade-policies.js";
import { walletsRoutes } from "./wallets.js";
import { walletIntelRoutes } from "./wallet-intel.js";
import { watchlistRoutes } from "./watchlist.js";
import { env } from "../env.js";
import { createDiscoveryRoutes } from "./discovery.js";
import { createMoonshotsRoutes } from "./moonshots.js";
import { readMoonshots } from "../services/moonshots-runtime.js";
import { createTraderCollectionRoutes } from "./trader-collections.js";
import { loadTraderCollection } from "../services/trader-collection-runtime.js";
import { discoveryService } from "../services/discovery-runtime.js";
import { createRecommendedSpendRoutes } from "./recommended-spend.js";
import { recommendedSpendService } from "../services/recommended-spend-runtime.js";
import { createAuthMiddleware } from "../auth.js";
import { checkRateLimit } from "../lib/rate-limit.js";
import { resolveSecurityClientIp } from "../lib/request-ip.js";

export async function registerRoutes(
  app: FastifyInstance,
  world?: WorldCore,
): Promise<void> {
  await app.register(metricsRoutes);
  await app.register(healthRoutes);
  if (env.contentEnabled) {
    const [{ contentRoutes }, { adminContentRoutes }] = await Promise.all([
      import("./content.js"),
      import("./admin-content.js"),
    ]);
    await app.register(contentRoutes);
    await app.register(adminContentRoutes);
  }
  await app.register(privyWebhookRoutes);
  await app.register(fundingRelayWebhookRoutes);
  await app.register(fundingRoutes);
  await app.register(positionActionRoutes);
  await app.register(metaRoutes);
  await app.register(analyticsRoutes);
  await app.register(tradePolicyRoutes);
  await app.register(clustersRoutes);
  await app.register(adminAuthRoutes);
  await app.register(adminServicePrincipalRoutes);
  await app.register(adminRoutes);
  await app.register(feesRoutes);
  await app.register(bridgeRoutes);
  await app.register(authRoutes, { worldConfigured: !!world });
  await app.register(socialRoutes, { worldConfigured: !!world });
  await app.register(socialAssetsRoutes);
  await app.register(onboardingRoutes);
  await app.register(telegramRoutes);
  await app.register(
    createTelegramBotTradingRoutes({ worldQuote: world?.quote }),
  );
  await app.register(embeddedWalletRoutes, {
    authorizeNetworkPayment: world?.authorizeNetworkPayment,
  });
  await app.register(polymarketPrivateRoutes, { prefix: "/trade/polymarket" });
  await app.register(limitlessPrivateRoutes, { prefix: "/trade/limitless" });
  if (world) {
    const { registerWorldRoutes } = await import("../world/trade-routes.js");
    registerWorldRoutes(
      app,
      world,
      createAuthMiddleware({ requireWallet: true }),
    );
  }
  await app.register(dflowPrivateRoutes, {
    prefix: "/trade/kalshi",
    strictKalshiSubmit: true,
  });
  await app.register(dflowPrivateRoutes, {
    prefix: "/trade/dflow",
    strictKalshiSubmit: false,
  });
  await app.register(polymarketProxyRoutes);
  await app.register(solanaRoutes);
  await app.register(pricesSseRoutes);
  await app.register(notificationsRoutes);
  await app.register(nativeNotificationsRoutes);
  await app.register(feedRoutes);
  await app.register(createDiscoveryRoutes(discoveryService));
  await app.register(createMoonshotsRoutes(readMoonshots));
  await app.register(createTraderCollectionRoutes(loadTraderCollection));
  await app.register(specialRoutes);
  await app.register(marketMapRoutes);
  await app.register(holdersRoutes);
  await app.register(marketRoutes);
  await app.register(
    createRecommendedSpendRoutes(
      recommendedSpendService,
      createAuthMiddleware({ touchSession: false }),
      (request, personal) =>
        checkRateLimit(
          `recommended-spend:${personal ? request.user?.id : resolveSecurityClientIp(request)}`,
          personal ? 60 : 100,
          60_000,
        ),
    ),
  );
  await app.register(eventRoutes);
  await app.register(executionsRoutes);
  await app.register(ordersRoutes);
  await app.register(tradesRoutes);
  await app.register(rewardsRoutes);
  await app.register(sharesRoutes);
  await app.register(signalsRoutes);
  await app.register(hunchesRoutes);
  await app.register(positionsRoutes);
  await app.register(walletsRoutes);
  await app.register(accountValueRoutes);
  await app.register(walletIntelRoutes);
  await app.register(watchlistRoutes);
}
