import {
  captureClientConsentAuthority,
  lockClientConsentSubject,
  type DrizzleDb,
} from "@ii-tonya/db";
import { sql } from "drizzle-orm";
import { sendSupportMessage } from "./promo-support.js";

export async function drainFocusGroupInstallmentReceipt(
  db: DrizzleDb,
  scope: { botKey: string; messagingConsentPolicyVersion: string },
  token: string,
) {
  // Commit the claim before sending. Telegram does not accept an idempotency
  // key for sendMessage; only an explicit rate-limit response is safe to retry.
  const payment = (
    await db.execute<{
      id: string;
      member_id: string;
      payer_user_id: string | null;
      chat: string;
    }>(sql`
    with next as (select p.id,m.telegram_user_id::text as chat from focus_group_payment_intents p
      join focus_group_members m on m.id=p.member_id
      where m.bot_key=${scope.botKey} and p.second_receipt_status='pending'
        and p.second_receipt_due_at<=clock_timestamp()
      order by p.second_receipt_due_at,p.id limit 1 for update of p skip locked)
    update focus_group_payment_intents p set second_receipt_status='sending',second_receipt_due_at=null
    from next where p.id=next.id returning p.id,p.member_id,p.payer_user_id,next.chat
  `)
  ).rows[0];
  if (!payment) return;
  await db.transaction(async (tx) => {
    if (payment.payer_user_id)
      await lockClientConsentSubject(tx, payment.payer_user_id);
    await tx.execute(
      sql`select id from focus_group_members where id=${payment.member_id}::uuid for no key update`,
    );
    const settled =
      (
        await tx.execute(sql`select 1 from focus_group_payment_intents p
      join focus_group_payment_intents first on first.member_id=p.member_id and first.installment=1
      where p.id=${payment.id}::uuid and p.second_receipt_status='sending'
        and p.payer_user_id=first.payer_user_id and fg_sale_notice_eligible(p.id)
        and not exists(select 1 from focus_group_refunds r where r.intent_id in(first.id,p.id))`)
      ).rows.length > 0;
    const authorized =
      settled &&
      payment.payer_user_id &&
      (await captureClientConsentAuthority(tx, {
        subjectId: payment.payer_user_id,
        botKey: scope.botKey,
        chatId: payment.chat,
        externalUserId: payment.chat,
        messagingPolicyVersion: scope.messagingConsentPolicyVersion,
      }));
    const result = authorized
      ? await sendSupportMessage(token, {
          chat_id: payment.chat,
          protect_content: true,
          text: "Второй платёж 25 000 ₽ получен. Поздравляем! Участие в фокус-группе оплачено полностью.",
        })
      : "definitely_not_sent";
    if (typeof result === "object") {
      await tx.execute(sql`update focus_group_payment_intents set second_receipt_status='pending',
        second_receipt_due_at=clock_timestamp()+make_interval(secs=>${result.retryAfterSeconds}::integer)
        where id=${payment.id}::uuid and second_receipt_status='sending'`);
      return;
    }
    await tx.execute(sql`update focus_group_payment_intents
      set second_receipt_status=${result === "definitely_not_sent" ? "unavailable" : result}
      where id=${payment.id}::uuid and second_receipt_status='sending'`);
  });
}
