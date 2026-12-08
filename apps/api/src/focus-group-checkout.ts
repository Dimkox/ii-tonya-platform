import { sql } from "drizzle-orm";
import { receiptPrompt } from "./focus-group-receipt-prompt.js";
import type { DrizzleDb } from "@ii-tonya/db";
import {
  createFocusGroupCheckout,
  reconcileFocusGroupPayment,
  type YooKassaNotification,
  type YooKassaClient,
  type YooKassaMode,
  type YooKassaReceiptContactPort,
  type YooKassaReceiptInput,
} from "@ii-tonya/integrations";
import type { FocusGroupCheckout } from "./focus-group-invitation.js";
import type { LmInput } from "./lm-promo-dialog.js";

class UnregisteredFocusGroupPayer extends Error {}

const selectionMessages = new Map([
  ["fg_category_required", "Сначала выберите категорию участия в этом чате."],
  ["fg_category_full", "Все места в вашей категории заняты."],
  [
    "fg_quota_reconciliation",
    "Менеджер проверяет ранее созданные платежи. Вернитесь к оплате позже.",
  ],
  ["fg_payment_window_closed", "Срок оплаты фокус-группы истёк."],
  [
    "fg_first_installment_required",
    "Второй взнос будет доступен после подтверждения первого взноса.",
  ],
  [
    "fg_payment_plan_conflict",
    "У вас уже есть заказ. Откройте ранее выбранный способ оплаты.",
  ],
  ["fg_member_required", "Сначала откройте приглашение в фокус-группу."],
]);

export function focusGroupCheckoutForBot(
  db: DrizzleDb,
  scopeKey: string,
  config: {
    client: YooKassaClient;
    mode: YooKassaMode;
    returnUrl: string;
    item: Omit<YooKassaReceiptInput["item"], "description">;
    contacts?: YooKassaReceiptContactPort;
  },
): (input: LmInput) => FocusGroupCheckout {
  return (input) =>
    async (plan, installment, receiptEmail, expectedCategory) => {
      const intent = await db
        .transaction(async (tx) => {
          if (expectedCategory) {
            const member = await tx.execute<{ id: string }>(
              sql`select id from focus_group_members where bot_key=${scopeKey} and telegram_user_id=${input.telegramUserId}::bigint for update`,
            );
            const assigned =
              member.rows[0] &&
              (await tx.execute(
                sql`select 1 from focus_group_quota_assignments where member_id=${member.rows[0].id}::uuid and category=${expectedCategory}`,
              ));
            if (!assigned?.rows.length)
              return {
                kind: "message" as const,
                text: "Выбрана другая категория. Откройте список и подтвердите актуальный выбор.",
                buttons: [
                  [
                    {
                      text: "Выбрать категорию",
                      callback_data: "fg:categories",
                    },
                  ],
                ],
              };
          }
          const gate = await tx.execute<{
            missing_interest: boolean;
          }>(sql`select exists(
          select 1 from focus_group_members m where m.bot_key=${scopeKey} and m.telegram_user_id=${input.telegramUserId}::bigint and m.source_type='SELF_SERVICE'
            and not exists(select 1 from focus_group_consultations l where l.member_id=m.id and l.kind='fg_interest_self_service')
            and not (${installment}::smallint=2 and exists(select 1 from focus_group_payment_intents first_pay
              where first_pay.member_id=m.id and first_pay.installment=1 and first_pay.captured_at is not null))
        ) as missing_interest`);
          if (gate.rows[0]?.missing_interest !== false)
            return {
              kind: "message" as const,
              text: "Чтобы подтвердить интерес к участию, нажмите «Хочу в Фокус-группу».",
              buttons: [
                [
                  {
                    text: "Хочу в Фокус-группу",
                    callback_data: "fg:interest:self",
                  },
                ],
              ],
            };
          const row = (
            await tx.execute<{
              id: string;
              amount_minor: string;
              captured_at: Date | null;
              attempt: number;
              attempt_key: string | null;
              provider_payment_id: string | null;
            }>(
              sql`select id, amount_minor::text, captured_at, provider_payment_id, attempt, attempt_key from fg_reserve_quota_payment(
          ${scopeKey}, ${input.telegramUserId}::bigint, ${plan}, ${installment}::smallint)`,
            )
          ).rows[0];
          if (!row) throw new Error("fg_checkout_reservation_missing");
          const owner = await tx.execute<{ payer: string | null }>(
            sql`select fg_bind_checkout_payer(${row.id}::uuid, ${scopeKey}, ${input.telegramUserId}::bigint) as payer`,
          );
          if (!owner.rows[0]?.payer) throw new UnregisteredFocusGroupPayer();
          return row;
        })
        .catch((failure: unknown) => {
          if (failure instanceof UnregisteredFocusGroupPayer) return null;
          const cause =
            failure instanceof Error && failure.cause instanceof Error
              ? failure.cause
              : failure;
          if (
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "P0001"
          ) {
            const message = selectionMessages.get(cause.message);
            if (
              cause.message === "fg_category_required" ||
              cause.message === "fg_category_full"
            )
              return {
                kind: "message" as const,
                text: message!,
                buttons: [
                  [
                    {
                      text: "Выбрать категорию",
                      callback_data: "fg:categories",
                    },
                  ],
                ],
              };
            if (message) return message;
          }
          throw failure;
        });
      if (intent && typeof intent === "object" && "kind" in intent)
        return intent;
      if (typeof intent === "string")
        return { kind: "message", text: intent, buttons: [] };
      if (!intent)
        return {
          kind: "message",
          text: "Для оплаты зарегистрируйтесь в промоботе. После регистрации отправьте /start и снова выберите способ оплаты.",
          buttons: [
            [{ text: "Зарегистрироваться", callback_data: "wl:first" }],
          ],
        };
      if (intent.captured_at)
        return {
          kind: "message",
          text: "Этот платёж уже получен.",
          buttons: [],
        };
      const email =
        receiptEmail ??
        (await config.contacts?.receiptContactForOrder(intent.id))?.email;
      if (!intent.provider_payment_id && !email)
        return {
          kind: "message",
          promptEmail: true,
          text: receiptPrompt(installment === 2 ? "second" : plan),
          buttons: [],
        };
      try {
        await db.execute(
          sql`select fg_begin_dispatch(${intent.id}::uuid,${intent.attempt}::integer)`,
        );
      } catch (failure) {
        const cause = failure instanceof Error ? failure.cause : undefined;
        if (
          !(cause instanceof Error) ||
          !("code" in cause) ||
          cause.code !== "P0001"
        )
          throw failure;
        const text =
          cause.message === "fg_hold_expired"
            ? "Время брони места истекло. Выберите способ оплаты ещё раз."
            : selectionMessages.get(cause.message);
        if (!text) throw failure;
        return { kind: "message", text, buttons: [] };
      }
      const checkout = await createFocusGroupCheckout(
        config.client,
        config.mode,
        {
          id: intent.id,
          paymentId: intent.provider_payment_id,
          attemptKey: intent.attempt_key,
          amountMinor: BigInt(intent.amount_minor),
        },
        email
          ? {
              returnUrl: config.returnUrl,
              receipt: {
                customer: { email },
                item: {
                  ...config.item,
                  description:
                    plan === "full"
                      ? "Участие в фокус-группе"
                      : `Участие в фокус-группе, взнос ${installment} из 2`,
                },
              },
            }
          : null,
        async (id) => {
          await db.execute(
            sql`select fg_bind_provider_payment(${intent.id}::uuid,${id},${intent.attempt}::integer)`,
          );
        },
      );
      if (checkout.canceled) {
        await db.execute(sql`update focus_group_payment_intents set attempt=attempt+1, attempt_key=gen_random_uuid(), provider_payment_id=null
        where id=${intent.id}::uuid and attempt=${intent.attempt} and provider_payment_id=${checkout.paymentId} and captured_at is null`);
        const action = installment === 2 ? "second" : plan;
        return {
          kind: "message",
          text: "Платёж отменён. Вы можете начать новую оплату.",
          buttons: [
            [
              {
                text: "Начать новую оплату",
                callback_data: `fg:pay:${action}`,
              },
            ],
          ],
        };
      }
      return checkout.url
        ? {
            kind: "message",
            text: "Ваша ссылка на оплату готова. Откройте её и оплатите удобным вам способом из предложенных на странице ЮKassa.",
            buttons: [[{ text: "Перейти к оплате", url: checkout.url }]],
          }
        : {
            kind: "message",
            text: "Платёж уже создан. Ссылка на оплату сейчас недоступна.",
            buttons: [],
          };
    };
}

export function focusGroupPaymentWebhook(
  db: DrizzleDb,
  config: Pick<
    Parameters<typeof focusGroupCheckoutForBot>[2],
    "client" | "mode"
  >,
) {
  return {
    async handle(
      notification: YooKassaNotification,
      refundPaymentHint?: string,
    ): Promise<"complete" | "absent" | "pending"> {
      const isRefund = notification.event === "refund.succeeded";
      if (
        !isRefund &&
        notification.event !== "payment.succeeded" &&
        notification.event !== "payment.canceled"
      )
        return "absent";
      const paymentId = isRefund ? refundPaymentHint : notification.object.id;
      if (!paymentId) return "absent";
      const intent = (
        await db.execute<{ id: string; amount_minor: string }>(
          sql`select id, amount_minor::text from focus_group_payment_intents where provider_payment_id=${paymentId}`,
        )
      ).rows[0];
      if (!intent) return "absent";
      const refund = isRefund
        ? await config.client.getRefund(notification.object.id)
        : null;
      if (
        refund &&
        (refund.id !== notification.object.id ||
          refund.paymentId !== paymentId ||
          refund.status !== "succeeded" ||
          refund.amount.currency !== "RUB")
      )
        return "pending";
      const result = await reconcileFocusGroupPayment(
        config.client,
        config.mode,
        { id: intent.id, paymentId, amountMinor: BigInt(intent.amount_minor) },
        async (captured) => {
          await db.transaction(async (tx) => {
            await tx.execute(sql`select fg_record_provider_capture(${intent.id}::uuid,
              ${paymentId}, ${intent.amount_minor}::bigint, 'RUB', ${captured}::timestamptz)`);
            if (refund) {
              const minor = BigInt(refund.amount.value.replace(".", ""));
              await tx.execute(sql`select fg_record_provider_refund(${paymentId}, ${refund.id},
                ${minor.toString()}::bigint, ${refund.createdAt}::timestamptz)`);
            }
          });
        },
      );
      if (result === "canceled" && notification.event === "payment.canceled") {
        await db.execute(sql`update focus_group_payment_intents set attempt=attempt+1, attempt_key=gen_random_uuid(), provider_payment_id=null
          where id=${intent.id}::uuid and provider_payment_id=${paymentId} and captured_at is null`);
        return "complete";
      }
      if (result !== "captured") return "pending";
      return "complete";
    },
  };
}
