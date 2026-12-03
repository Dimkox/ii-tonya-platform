import type { YooKassaClient } from "./client.js";
import type { YooKassaMode, YooKassaReceiptInput } from "./contracts.js";

/** Only records a fresh authenticated provider read bound to a local FG intent. */
export async function reconcileFocusGroupPayment(
  client: Pick<YooKassaClient, "getPayment">,
  mode: YooKassaMode,
  intent: { id: string; paymentId: string; amountMinor: bigint },
  record: (capturedAt: string) => Promise<void>,
): Promise<"pending" | "canceled" | "captured"> {
  const payment = await client.getPayment(intent.paymentId);
  if (
    payment.id !== intent.paymentId ||
    payment.metadata.purpose !== "focus_group" ||
    payment.metadata.operation_id !== intent.id ||
    payment.test !== (mode === "test") ||
    payment.amount.currency !== "RUB" ||
    BigInt(payment.amount.value.replace(".", "")) !== intent.amountMinor
  )
    throw new Error("fg_provider_binding_mismatch");
  if (payment.status === "canceled") return "canceled";
  if (payment.status !== "succeeded") return "pending";
  if (
    !payment.paid ||
    !payment.capturedAt ||
    Date.parse(payment.capturedAt) < Date.parse(payment.createdAt)
  )
    throw new Error("fg_provider_capture_invalid");
  await record(payment.capturedAt);
  return "captured";
}

export async function createFocusGroupCheckout(
  client: Pick<YooKassaClient, "createPayment" | "getPayment">,
  mode: YooKassaMode,
  intent: { id: string; paymentId: string | null; amountMinor: bigint },
  terms: { receipt: YooKassaReceiptInput; returnUrl: string },
  bind: (paymentId: string) => Promise<void>,
): Promise<{ paymentId: string; url: string | null }> {
  if (intent.amountMinor !== 4800000n && intent.amountMinor !== 2500000n)
    throw new Error("fg_checkout_amount_invalid");
  const payment = intent.paymentId
    ? await client.getPayment(intent.paymentId)
    : await client.createPayment({
        amountMinor: intent.amountMinor,
        idempotencyKey: intent.id,
        description: terms.receipt.item.description,
        returnUrl: terms.returnUrl,
        metadata: { purpose: "focus_group", operation_id: intent.id },
        receipt: terms.receipt,
      });
  if (
    (intent.paymentId !== null && payment.id !== intent.paymentId) ||
    payment.metadata.operation_id !== intent.id ||
    payment.metadata.purpose !== "focus_group" ||
    payment.test !== (mode === "test") ||
    payment.amount.currency !== "RUB" ||
    BigInt(payment.amount.value.replace(".", "")) !== intent.amountMinor
  )
    throw new Error("fg_provider_binding_mismatch");
  await bind(payment.id);
  if (payment.status !== "pending" || payment.paid || !payment.confirmation)
    return { paymentId: payment.id, url: null };
  const url = new URL(payment.confirmation.url);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "yoomoney.ru" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 2048
  )
    throw new Error("fg_confirmation_url_invalid");
  return { paymentId: payment.id, url: url.href };
}
