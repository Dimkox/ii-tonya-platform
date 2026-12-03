import { expect, it } from "vitest";
import { createFocusGroupPaymentOptions } from "./focus-group-payment-options.js";

it("assembles direct-shop checkout and its webhook only for an enabled focus group", () => {
  const config = {
    features: { yookassa: true },
    expertApplicant: { focusGroupEnabled: true },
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
