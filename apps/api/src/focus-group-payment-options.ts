import {
  createPaymentsPilotServerOptions,
  PaymentsPilotStatus,
} from "./payments-pilot.js";
import type { RuntimeConfig } from "@ii-tonya/config";
import {
  PostgresPaymentsPilotLedger,
  PostgresWebhookInboxRepository,
  type DrizzleDb,
} from "@ii-tonya/db";
import { createYooKassaClient } from "@ii-tonya/integrations";
import type { YooKassaWebhookDependencies } from "./routes/yookassa-webhook.js";
import { effectivePeerAddress } from "./yookassa-peer.js";

export function createFocusGroupPaymentOptions(
  config: RuntimeConfig,
  db: DrizzleDb,
  env: NodeJS.ProcessEnv = process.env,
) {
  const shop = config.yookassa;
  if (
    !config.expertApplicant?.focusGroupEnabled ||
    !config.expertApplicant.focusGroupCheckoutEnabled ||
    !config.features.yookassa ||
    !shop ||
    config.yookassaGateway ||
    config.paymentsPilot
  )
    return undefined;
  const secretKey = env.YOOKASSA_SECRET_KEY;
  if (!secretKey) throw new Error("fg_checkout_credentials_unavailable");
  const client = createYooKassaClient({
    mode: shop.mode,
    shopId: shop.shopId,
    secretKey,
    maxPaymentAmountMinor: 4800000n,
  });
  const priorPilot = new PaymentsPilotStatus(
    client,
    new PostgresPaymentsPilotLedger(db),
  );
  const yookassaWebhook: Omit<YooKassaWebhookDependencies, "onboarding"> = {
    effectivePeerAddress,
    pilot: { handle: (event) => priorPilot.handleNotification(event) },
    inbox: new PostgresWebhookInboxRepository(db),
    verify: async () => null,
    deliver: async () => {
      throw new Error("fg_unbound_delivery");
    },
    resolveSucceeded: async () => undefined,
  };
  return {
    focusGroupCheckout: {
      client,
      mode: shop.mode,
      returnUrl: shop.returnUrl,
      item: shop.receipt,
    },
    yookassaWebhook,
  };
}

export function createDirectShopServerOptions(
  config: RuntimeConfig,
  db: DrizzleDb,
  env: NodeJS.ProcessEnv = process.env,
) {
  return (
    createPaymentsPilotServerOptions(config, db, { env }) ??
    createFocusGroupPaymentOptions(config, db, env)
  );
}
