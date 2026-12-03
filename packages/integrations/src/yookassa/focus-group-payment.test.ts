import { expect, it, vi } from "vitest";
import {
  createFocusGroupCheckout,
  reconcileFocusGroupPayment,
} from "./focus-group-payment.js";

const intent = { id: "local", paymentId: "provider", amountMinor: 2500000n };
const payment = {
  id: "provider",
  metadata: { purpose: "focus_group", operation_id: "local" },
  status: "succeeded" as const,
  test: true,
  paid: true,
  amount: { value: "25000.00", currency: "RUB" as const },
  createdAt: "2026-12-01T10:00:00Z",
  capturedAt: "2026-12-01T10:01:00Z",
  refundable: true,
};
it("records the provider capture timestamp of a matched installment", async () => {
  const record = vi.fn();
  const client = { getPayment: vi.fn(async () => payment) };
  expect(await reconcileFocusGroupPayment(client, "test", intent, record)).toBe(
    "captured",
  );
  expect(client.getPayment).toHaveBeenCalledWith(intent.paymentId);
  expect(record).toHaveBeenCalledWith(payment.capturedAt);
});
it.each([
  { test: false },
  { paid: false },
  { id: "different" },
  { metadata: { purpose: "focus_group", operation_id: "foreign" } },
  { amount: { value: "48000.00", currency: "RUB" as const } },
])("rejects a mismatched or unconfirmed capture", async (changes) => {
  const record = vi.fn();
  await expect(
    reconcileFocusGroupPayment(
      { getPayment: async () => ({ ...payment, ...changes }) },
      "test",
      intent,
      record,
    ),
  ).rejects.toThrow();
  expect(record).not.toHaveBeenCalled();
});

it("creates checkout with the reserved key and fiscal receipt, then reads the same bound payment on retry", async () => {
  const response = {
    ...payment,
    paid: false,
    status: "pending" as const,
    confirmation: {
      type: "redirect" as const,
      url: "https://yoomoney.ru/checkout/example",
    },
  };
  const client = {
    createPayment: vi.fn(async () => response),
    getPayment: vi.fn(async () => response),
  };
  const terms = {
    returnUrl: "https://ii-tonya.ru",
    receipt: {
      customer: { email: "fixture@example.test" },
      item: {
        description: "Участие в фокус-группе",
        vatCode: 1 as const,
        paymentSubject: "service",
        paymentMode: "full_payment",
      },
    },
  };
  const bind = vi.fn();
  const first = await createFocusGroupCheckout(
    client,
    "test",
    { ...intent, paymentId: null },
    terms,
    bind,
  );
  expect(first.url).toBe(response.confirmation.url);
  expect(client.createPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      idempotencyKey: intent.id,
      amountMinor: 2500000n,
      receipt: terms.receipt,
    }),
  );
  expect(bind).toHaveBeenCalledWith(response.id);
  expect(
    await createFocusGroupCheckout(client, "test", intent, terms, bind),
  ).toEqual(first);
  const replacement = { ...intent, paymentId: null, attempt: 2 };
  await Promise.all([
    createFocusGroupCheckout(client, "test", replacement, terms, bind),
    createFocusGroupCheckout(client, "test", replacement, terms, bind),
  ]);
  expect(client.createPayment.mock.calls.slice(1)).toEqual([
    [expect.objectContaining({ idempotencyKey: "local-2" })],
    [expect.objectContaining({ idempotencyKey: "local-2" })],
  ]);
  expect(client.createPayment).toHaveBeenCalledTimes(3);
  expect(client.getPayment).toHaveBeenCalledWith(intent.paymentId);
});

it("reports a verified cancellation so checkout can advance its durable attempt", async () => {
  const client = {
    getPayment: vi.fn(async () => ({
      ...payment,
      status: "canceled" as const,
      paid: false,
    })),
    createPayment: vi.fn(),
  };
  const result = await createFocusGroupCheckout(
    client,
    "test",
    intent,
    {} as never,
    vi.fn(),
  );
  expect(result).toMatchObject({ paymentId: "provider", canceled: true });
  expect(client.createPayment).not.toHaveBeenCalled();
});
