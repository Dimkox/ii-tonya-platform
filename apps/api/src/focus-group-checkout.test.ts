import { expect, it, vi } from "vitest";
import {
  focusGroupCheckoutForBot,
  focusGroupPaymentWebhook,
} from "./focus-group-checkout.js";

it.each(["bound", "foreign", "pending"] as const)(
  "checks authenticated refund and payment before recording %s refund",
  async (scenario) => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ id: "intent", amount_minor: "4800000" }],
      })
      .mockResolvedValue({ rows: [] });
    const getRefund = vi.fn(async () => ({
      id: "refund",
      paymentId: scenario === "foreign" ? "other" : "payment",
      status: scenario === "pending" ? "pending" : "succeeded",
      amount: { value: "20000.00", currency: "RUB" },
      createdAt: "2026-12-03T02:00:00Z",
    }));
    const getPayment = vi.fn(async () => ({
      id: "payment",
      test: true,
      status: "succeeded",
      paid: true,
      metadata: { purpose: "focus_group", operation_id: "intent" },
      amount: { value: "48000.00", currency: "RUB" },
      createdAt: "2026-12-01T01:00:00Z",
      capturedAt: "2026-12-01T02:00:00Z",
    }));
    const transaction = vi.fn(
      async (work: (tx: { execute: typeof execute }) => Promise<void>) =>
        work({ execute }),
    );
    const handler = focusGroupPaymentWebhook(
      { execute, transaction } as never,
      {
        client: { getPayment, getRefund } as never,
        mode: "test",
      },
    );
    const result = await handler.handle(
      {
        type: "notification",
        event: "refund.succeeded",
        object: { id: "refund" },
      },
      "payment",
    );
    expect(result).toBe(scenario === "bound" ? "complete" : "pending");
    expect(transaction).toHaveBeenCalledTimes(scenario === "bound" ? 1 : 0);
    expect(getRefund).toHaveBeenCalledWith("refund");
    expect(getPayment).toHaveBeenCalledTimes(scenario === "bound" ? 1 : 0);
    expect(execute).toHaveBeenCalledTimes(scenario === "bound" ? 3 : 1);
  },
);

it.each([
  ["fg_payment_window_closed", "Срок оплаты"],
  ["fg_first_installment_required", "первого взноса"],
  ["fg_payment_plan_conflict", "ранее выбранный"],
  ["fg_member_required", "приглашение"],
  ["fg_category_required", "категорию"],
  ["fg_category_full", "заняты"],
  ["fg_quota_reconciliation", "проверяет"],
])(
  "explains an unavailable selection without contacting the provider: %s",
  async (message, expected) => {
    const error = Object.assign(new Error(message), { code: "P0001" });
    const transaction = vi
      .fn()
      .mockRejectedValue(new Error("query failed", { cause: error }));
    const contacts = { receiptContactForOrder: vi.fn() };
    const checkout = focusGroupCheckoutForBot(
      { transaction } as never,
      "scope",
      { contacts } as never,
    );
    const response = await checkout({ telegramUserId: "42" } as never)(
      "full",
      1,
    );
    expect(response.text).toContain(expected);
    expect(response.buttons).toEqual(
      message === "fg_category_required" || message === "fg_category_full"
        ? [[{ text: "Выбрать категорию", callback_data: "fg:categories" }]]
        : [],
    );
    expect(contacts.receiptContactForOrder).not.toHaveBeenCalled();
  },
);

it("opens the normal waitlist registration for an invited payer without an active identity", async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ missing_interest: false }] })
    .mockResolvedValueOnce({
      rows: [
        {
          id: "intent",
          amount_minor: "2500000",
          attempt: 1,
          provider_payment_id: null,
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ payer: null }] });
  const transaction = async (
    work: (tx: { execute: typeof execute }) => Promise<unknown>,
  ) => work({ execute });
  const checkout = focusGroupCheckoutForBot(
    { transaction } as never,
    "scope",
    {} as never,
  );
  const response = await checkout({ telegramUserId: "42" } as never)(
    "split",
    1,
  );
  expect(response.buttons).toEqual([
    [{ text: "Зарегистрироваться", callback_data: "wl:first" }],
  ]);
  expect(response.text).toContain("/start");
});

it.each(["full", "split"] as const)(
  "refuses an unrequested organic %s payment before reservation or provider calls",
  async (plan) => {
    const execute = vi
      .fn()
      .mockResolvedValue({ rows: [{ missing_interest: true }] });
    const db = {
      transaction: async (
        work: (t: { execute: typeof execute }) => Promise<unknown>,
      ) => work({ execute }),
    };
    const client = { createPayment: vi.fn() };
    const payment = focusGroupCheckoutForBot(db as never, "scope", {
      client,
    } as never);
    const message = await payment({ telegramUserId: "42" } as never)(
      plan,
      1,
      "expert@example.org",
    );
    expect(message.buttons.flat()).toContainEqual({
      text: "Хочу в Фокус-группу",
      callback_data: "fg:interest:self",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(client.createPayment).not.toHaveBeenCalled();
  },
);
it("rotates only the locally bound attempt after an authenticated terminal cancellation", async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [{ id: "intent", amount_minor: "2500000" }],
    })
    .mockResolvedValue({ rows: [] });
  const getPayment = vi.fn(async () => ({
    id: "bound",
    test: true,
    status: "canceled",
    paid: false,
    metadata: { purpose: "focus_group", operation_id: "intent" },
    amount: { value: "25000.00", currency: "RUB" },
  }));
  const handler = focusGroupPaymentWebhook({ execute } as never, {
    mode: "test",
    client: { getPayment } as never,
  });
  expect(
    await handler.handle({
      type: "notification",
      event: "payment.canceled",
      object: { id: "bound" },
    }),
  ).toBe("complete");
  expect(getPayment).toHaveBeenCalledWith("bound");
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each([
  ["full", 1, 4800000],
  ["split", 1, 2500000],
  ["split", 2, 2500000],
] as const)(
  "requires email and attaches a separate fiscal receipt for %s installment %i",
  async (plan, part, amount) => {
    const tx = { execute: vi.fn() };
    const id = "intent-" + part;
    const db = {
      transaction: async (work: (t: typeof tx) => Promise<unknown>) => {
        tx.execute
          .mockResolvedValueOnce({ rows: [{ missing_interest: false }] })
          .mockResolvedValueOnce({
            rows: [
              {
                id,
                amount_minor: String(amount),
                attempt: 1,
                attempt_key: id,
                provider_payment_id: null,
              },
            ],
          })
          .mockResolvedValueOnce({ rows: [{ payer: "owner" }] });
        return work(tx);
      },
      execute: vi.fn(async () => ({ rows: [] })),
    };
    const createPayment = vi.fn(async () => ({
      id: "provider",
      test: true,
      metadata: { purpose: "focus_group", operation_id: id },
      amount: { value: (amount / 100).toFixed(2), currency: "RUB" },
      status: "pending",
      paid: false,
      confirmation: { url: "https://yoomoney.ru/checkout" },
    }));
    const begin = focusGroupCheckoutForBot(db as never, "scope", {
      client: { createPayment },
      mode: "test",
      contacts: {
        receiptContactForOrder: async () => ({ phone: "+79990000000" }),
      },
      item: {},
      returnUrl: "https://example.org",
    } as never)({ telegramUserId: "42" } as never);
    expect((await begin(plan, part)).promptEmail).toBe(true);
    expect(createPayment).not.toHaveBeenCalled();
    await begin(plan, part, "buyer@example.org");
    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountMinor: BigInt(amount),
        receipt: expect.objectContaining({
          customer: { email: "buyer@example.org" },
        }),
      }),
    );
  },
);
