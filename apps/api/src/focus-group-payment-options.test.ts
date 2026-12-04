import { expect, it } from "vitest";
import {
  createFocusGroupPaymentOptions,
  createDirectShopServerOptions,
} from "./focus-group-payment-options.js";

it("assembles direct-shop checkout and its webhook only for an enabled focus group", () => {
  const config = {
    features: { yookassa: true },
    expertApplicant: {
      focusGroupEnabled: true,
      focusGroupCheckoutEnabled: true,
    },
    yookassa: {
      mode: "test",
      shopId: "12345",
      returnUrl: "https://ii-tonya.ru/",
      receipt: {
        vatCode: 1,
        paymentMode: "full_payment",
        paymentSubject: "service",
      },
    },
  };
  const make = (cfg: unknown) =>
    createFocusGroupPaymentOptions(cfg as never, {} as never, {
      YOOKASSA_SECRET_KEY: "fixture-secret-key",
    });
  expect(make(config)?.focusGroupCheckout.mode).toBe("test");
  expect(make(config)?.yookassaWebhook.inbox).toBeDefined();
  expect(make({ ...config, expertApplicant: {} })).toBeUndefined();
  expect(make({ ...config, paymentsPilot: {} })).toBeUndefined();
});

it("retains the pilot webhook when the saved pilot checkout is disabled", () => {
  const config = {
    features: { yookassa: true },
    expertApplicant: {
      focusGroupEnabled: true,
      focusGroupCheckoutEnabled: true,
    },
    paymentsPilot: {
      checkoutEnabled: false,
      principalId: "00000000-0000-4000-8000-000000000001",
      maxAmountMinor: 1000n,
    },
    yookassa: {
      mode: "live",
      shopId: "12345",
      returnUrl: "https://ii-tonya.ru/",
      receipt: {
        vatCode: 1,
        paymentMode: "full_payment",
        paymentSubject: "service",
      },
    },
  };
  const make = (cfg: unknown) =>
    createDirectShopServerOptions(cfg as never, {} as never, {
      YOOKASSA_SECRET_KEY: "fixture-secret-key",
    });
  expect(make(config)).not.toHaveProperty("focusGroupCheckout");
  expect(make(config)).toMatchObject({
    yookassaWebhook: { pilot: { handle: expect.any(Function) } },
  });
  expect(
    make({
      ...config,
      paymentsPilot: { ...config.paymentsPilot, checkoutEnabled: true },
    }),
  ).not.toHaveProperty("focusGroupCheckout");
});
