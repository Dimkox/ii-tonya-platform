import { randomBytes } from "node:crypto";
import { loadEnv } from "@ii-tonya/config";
import type { DrizzleDb } from "@ii-tonya/db";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createFocusGroupPaymentOptions } from "./focus-group-payment-options.js";
import { createDefaultLifecycle } from "./server.js";

it("reports ready for the configured focus group shop only with checkout and webhook capabilities", async () => {
  const env = {
    DATABASE_URL: "postgresql://localhost/test",
    ALLOW_INSECURE_LOCAL_DATABASE: "true",
    EXPERT_APPLICANT_ENABLED: "true",
    EXPERT_PROMO_TELEGRAM_BOT_ID: "12345",
    EXPERT_PROMO_TELEGRAM_BOT_KEY: "readiness-test",
    EXPERT_PROMO_TELEGRAM_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    EXPERT_PROMO_MESSAGING_CONSENT_POLICY_VERSION: "readiness-test",
    FOCUS_GROUP_ENABLED: "true",
    FOCUS_GROUP_CHECKOUT_ENABLED: "true",
    PAYMENTS_ENABLED: "true",
    PAYMENT_PROVIDER: "yookassa",
    YOOKASSA_ENABLED: "true",
    YOOKASSA_MODE: "live",
    YOOKASSA_SHOP_ID: "12345",
    YOOKASSA_SECRET_KEY: randomBytes(32).toString("hex"),
    YOOKASSA_SECRET_REF: "env://YOOKASSA_SECRET_KEY",
    YOOKASSA_RETURN_URL: "https://ii-tonya.ru/",
    YOOKASSA_RECEIPT_VAT_CODE: "1",
    YOOKASSA_RECEIPT_PAYMENT_SUBJECT: "service",
    YOOKASSA_RECEIPT_PAYMENT_MODE: "full_payment",
  };
  const config = loadEnv(env);
  const db = {
    execute: async () => ({ rows: [{ present: true, fresh: true }] }),
  } as unknown as DrizzleDb;
  const shop = createFocusGroupPaymentOptions(config, db, env);
  if (!shop) throw new Error("expected focus group direct shop");

  const deps = await createDefaultLifecycle(shop).dependencies(config, db);
  const app = await buildApp(deps);
  try {
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ready",
      checks: { adapters: true },
    });
  } finally {
    await app.close();
  }

  for (const capabilities of [
    { focusGroupCheckout: shop.focusGroupCheckout },
    { yookassaWebhook: shop.yookassaWebhook },
  ]) {
    const partial = await createDefaultLifecycle(capabilities).dependencies(
      config,
      db,
    );
    expect((await partial.readiness.check()).adapters).toBe(false);
  }
  // The parser currently only admits Planerka as disabled. Defend at the
  // readiness boundary if an unsupported integration reaches it enabled.
  const unexpected = structuredClone(config);
  Reflect.set(unexpected.integrations, "planerka", true);
  const unsupported = await createDefaultLifecycle(shop).dependencies(
    unexpected,
    db,
  );
  expect((await unsupported.readiness.check()).adapters).toBe(false);
});
