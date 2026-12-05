import {
  drainFocusGroupContacts,
  listFocusGroupConsultations,
} from "./focus-group-contacts.js";
import { createPromoSupport } from "./promo-support.js";
import { drainFocusGroupInstallmentReceipt } from "./focus-group-installment-receipt.js";
import { createPromoSupportStore } from "./promo-support-store.js";
import { createLmCards } from "./lm-cards.js";
import { sql } from "drizzle-orm";
import type { RuntimeConfig } from "@ii-tonya/config";
import type { DrizzleDb } from "@ii-tonya/db";
import type { LmStaffCapability } from "./routes/lm-staff.js";
import {
  deliverLmEvent,
  sendFocusGroupOnboardingInvite,
  sendFocusGroupChatInvite,
  sendFocusGroupClosure,
  sendFocusGroupEnrollmentReminder,
  sendFocusGroupPayoutNotice,
  sendFocusGroupPaidConfirmation,
  sendFocusGroupInstallmentReminder,
  sendFocusGroupSaleNotice,
  type LmDestinations,
  type LmEvent,
} from "./lm-notifications.js";

function getStaffComposition(
  db: DrizzleDb,
  config: RuntimeConfig,
  env: NodeJS.ProcessEnv,
):
  | {
      staff: LmStaffCapability;
      destination: { staffToken: string; chatId: string };
    }
  | undefined {
  if (!env.LM_STAFF_ENABLED || env.LM_STAFF_ENABLED === "false")
    return undefined;
  const staffToken = env.LM_STAFF_BOT_TOKEN;
  const staffBotId = staffToken?.split(":")[0];
  const chatId = env.LM_STAFF_CHAT_ID;
  const managers = env.LM_STAFF_MANAGER_IDS?.split(",").map((id) => id.trim());
  const webhookSecret = env.LM_STAFF_WEBHOOK_SECRET;
  const promo = config.expertApplicant;
  const promoToken = promo?.botToken;
  if (
    env.LM_STAFF_ENABLED !== "true" ||
    !promo ||
    !config.features.expertApplicant ||
    !promoToken ||
    !staffToken ||
    !staffBotId ||
    !/^[1-9]\d{4,15}:[A-Za-z0-9_-]{30,64}$/u.test(staffToken) ||
    !chatId ||
    !/^-[1-9]\d{0,15}$/u.test(chatId) ||
    !Number.isSafeInteger(Number(chatId)) ||
    !managers?.length ||
    managers.some(
      (id) => !/^[1-9]\d{0,15}$/u.test(id) || !Number.isSafeInteger(Number(id)),
    ) ||
    !webhookSecret ||
    /placeholder/iu.test(webhookSecret) ||
    !/^[A-Za-z0-9_-]{32,256}$/u.test(webhookSecret) ||
    [promo.webhookSecret, config.telegramWebhookSecret].includes(
      webhookSecret,
    ) ||
    [
      promo.botId,
      config.clientTelegramBotToken?.split(":")[0],
      config.expertSession?.botToken?.split(":")[0],
    ].includes(staffBotId)
  )
    throw new Error("lm_staff_configuration_invalid");
  return {
    destination: { staffToken, chatId },
    staff: {
      staffBotId,
      chatId,
      managerIds: new Set(managers),
      ...(promo.focusGroupEnabled
        ? {
            listFocusGroupConsultations: (after: string | null) =>
              listFocusGroupConsultations(
                db,
                promo.botKey,
                after,
                promo.messagingConsentPolicyVersion,
              ),
            async listAnnulledFocusSeats(after: string) {
              const result = await db.execute<{
                id: string;
              }>(sql`select m.telegram_user_id::text as id from focus_group_quota_assignments a
                join focus_group_members m on m.id=a.member_id where a.bot_key=${promo.botKey} and a.annulled_at is not null
                and m.telegram_user_id>${after}::bigint order by m.telegram_user_id limit 20`);
              return result.rows.map((row) => row.id);
            },
            async setFocusQuota(
              category: string,
              capacity: number,
              actor: string,
            ) {
              const result = await db.execute<{ saved: boolean }>(
                sql`select fg_set_quota(${promo.botKey},${category},${capacity}::integer,${actor}::bigint) as saved`,
              );
              return result.rows[0]?.saved === true;
            },
            async assignFocusQuota(
              category: string,
              target: string,
              actor: string,
            ) {
              const result = await db.execute<{ saved: boolean }>(
                sql`select fg_assign_quota(${promo.botKey},${target}::bigint,${category},${actor}::bigint) as saved`,
              );
              return result.rows[0]?.saved === true;
            },
            async decideFocusGroupPayout(
              batch: string,
              action: "paid" | "defer",
              actor: string,
              reason: string | null,
            ) {
              const result = await db.execute<{ saved: boolean }>(
                sql`select fg_decide_payout(${promo.botKey}, ${batch}::uuid, ${action}, ${actor}::bigint, ${reason}::text) as saved`,
              );
              return result.rows[0]?.saved === true;
            },
            async requestOnboarding(target: string, actor: string) {
              const result = await db.execute<{ queued: boolean }>(
                sql`select fg_request_onboarding(${promo.botKey}, ${target}::bigint, ${actor}::bigint) as queued`,
              );
              return result.rows[0]?.queued === true;
            },
          }
        : {}),
      webhookSecret,
      async decide(id, action, reason, actor) {
        return db.transaction(async (tx) => {
          // Serialize decisions and uploads on the same partner before checking which
          // immutable notice the manager actually reviewed. Old keyboards stay in chat.
          const claim = await tx.execute<{ request_id: string }>(sql`
          select e.request_id from lm_events e
          join lm_contract_requests r on r.id=e.request_id
          join partners_lm_temp p on p.id=r.partner_id
          where e.id=${id}::uuid and e.kind in ('staff_contract','staff_scan') and p.is_current
          for update of p
        `);
          const request = claim.rows[0]?.request_id;
          if (!request) return false;
          const latest = await tx.execute<{ id: string }>(sql`
          select id from lm_events where request_id=${request}::uuid
          and kind in ('staff_scan','staff_contract') order by created_at desc,id desc limit 1
        `);
          if (latest.rows[0]?.id !== id) return false;
          const decision = await tx.execute<{ ok: boolean }>(sql`
          select lm_decide_contract(${request}::uuid, ${action}, ${reason}, ${actor}::bigint) as ok
        `);
          return decision.rows[0]?.ok === true;
        });
      },
      async decidePayout(id, action, reason, actor) {
        const result = await db.execute<{ ok: boolean }>(
          sql`select lm_decide_payout(${id}::uuid, ${action}, ${reason}, ${actor}::bigint) as ok`,
        );
        return result.rows[0]?.ok === true;
      },
      async payoutStatus(id) {
        const result = await db.execute<{ status: string }>(
          sql`select status from lm_payout_requests where request_id=${id}::uuid`,
        );
        return result.rows[0]?.status;
      },
      async markPaid(id, actor) {
        const result = await db.execute<{ ok: boolean }>(
          sql`select lm_mark_paid(${id}::uuid, ${actor}::bigint) as ok`,
        );
        return result.rows[0]?.ok === true;
      },
    },
  };
}

export function createLmComposition(
  db: DrizzleDb,
  config: RuntimeConfig,
  env: NodeJS.ProcessEnv,
) {
  const validated = getStaffComposition(db, config, env);
  const scope = config.expertApplicant;
  if (
    !scope?.botToken ||
    !config.features.expertApplicant ||
    (!validated && !scope.waitlistLmEnabled)
  )
    return undefined;
  const cards =
    validated && scope.waitlistLmEnabled
      ? createLmCards(
          db,
          env,
          scope.botToken,
          validated.destination.staffToken,
          validated.staff.managerIds,
          scope.botKey,
        )
      : undefined;
  const [managerId] = validated?.staff.managerIds ?? [];
  const support =
    validated?.staff.managerIds.size === 1 && managerId
      ? createPromoSupport(
          createPromoSupportStore(
            db,
            scope.botKey,
            scope.messagingConsentPolicyVersion,
          ),
          {
            promoToken: scope.botToken,
            staffToken: validated.destination.staffToken,
            managerId,
          },
        )
      : undefined;
  const destination: LmDestinations = {
    promoToken: scope.botToken,
    contractAvailable: Boolean(validated && scope.waitlistLmContractUrl),
    ...validated?.destination,
  };
  // Separate claim scopes ensure that a guest-only process leaves staff work
  // untouched for an explicitly configured staff bot.
  const allowedKinds = validated
    ? sql`true`
    : sql`kind in ('promo_accrued','promo_threshold','promo_approved','promo_rejected','promo_docs','promo_paid','promo_payout_rejected')`;
  let payoutCheckAfter = 0;
  let reconcileAfter = 0;
  return {
    ...(support ? { promoSupport: support.promo } : {}),
    ...(validated
      ? {
          staff: {
            ...validated.staff,
            ...(support ? { support: support.staff } : {}),
            ...(cards ? { cardFormLink: cards.staffLink } : {}),
          },
        }
      : {}),
    ...(cards ? { cards } : {}),
    async drain() {
      if (scope.focusGroupEnabled)
        await drainFocusGroupInstallmentReceipt(
          db,
          scope,
          destination.promoToken,
        );
      if (validated && scope.focusGroupEnabled) {
        if (validated.staff.managerIds.size === 1) {
          const [manager] = validated.staff.managerIds;
          if (manager)
            await drainFocusGroupContacts(
              db,
              scope,
              destination.promoToken,
              validated.destination.staffToken,
              manager,
            );
        }
        if (Date.now() >= payoutCheckAfter) {
          await db.execute(sql`select fg_annul_overdue(${scope.botKey})`);
          await db.execute(sql`select fg_run_daily_payouts(${scope.botKey})`);
          await db.execute(
            sql`select fg_queue_installment_reminders(${scope.botKey},clock_timestamp())`,
          );
          await db.execute(
            sql`select fg_close_enrollment(${scope.botKey},clock_timestamp())`,
          );
          await db.execute(
            sql`select fg_archive_sales_managers(${scope.botKey},clock_timestamp())`,
          );
          payoutCheckAfter = Date.now() + 60_000;
        }
        await db.transaction(async (tx) => {
          const pending = await tx.execute<{
            id: string;
            chat_id: string;
            day: 20 | 23 | 25;
            campaign_day: string;
            second_due: boolean;
            first_plan: string | null;
          }>(sql`
            select m.id,m.telegram_user_id::text as chat_id,extract(day from r.campaign_day)::int as day,
              r.campaign_day::text,r.second_due,r.first_plan from fg_campaign_reminders(${scope.botKey},now()) r
            join focus_group_members m on m.id=r.member_id where
              (m.campaign_reminder_attempt_at is null or m.campaign_reminder_attempt_at<now()-interval '3 minutes')
            order by m.id limit 1 for update of m skip locked`);
          const member = pending.rows[0];
          if (!member) return;
          await tx.execute(
            sql`update focus_group_members set campaign_reminder_attempt_at=clock_timestamp() where id=${member.id}::uuid`,
          );
          try {
            await sendFocusGroupEnrollmentReminder(
              destination.promoToken,
              member.chat_id,
              member.day,
              member.second_due,
              globalThis.fetch,
              member.first_plan,
            );
          } catch {
            return;
          }
          await tx.execute(
            sql`update focus_group_members set campaign_reminder_day=${member.campaign_day}::date where id=${member.id}::uuid`,
          );
        });
        await db.transaction(async (tx) => {
          const pending = await tx.execute<{ id: string; chat_id: string }>(sql`
            select m.id,m.telegram_user_id::text as chat_id from focus_group_members m
            where m.bot_key=${scope.botKey} and m.enrollment_closed_at is not null and m.closure_notice_sent_at is null
              and (m.closure_notice_attempt_at is null or m.closure_notice_attempt_at < now()-interval '3 minutes')
              and not exists (select 1 from focus_group_payment_intents p where p.member_id=m.id and p.captured_at is not null)
            order by m.enrollment_closed_at,m.id limit 1 for update of m skip locked`);
          const member = pending.rows[0];
          if (!member) return;
          await tx.execute(
            sql`update focus_group_members set closure_notice_attempt_at=clock_timestamp() where id=${member.id}::uuid`,
          );
          try {
            await sendFocusGroupClosure(destination.promoToken, member.chat_id);
          } catch {
            return;
          }
          await tx.execute(
            sql`update focus_group_members set closure_notice_sent_at=clock_timestamp() where id=${member.id}::uuid`,
          );
        });
        await db.transaction(async (tx) => {
          const pending = await tx.execute<{
            id: string;
            manager: string | null;
            participant: string;
            kind: "organic" | "full" | "first" | "second";
          }>(sql`
            select n.intent_id as id, sm.telegram_user_id::text as manager,
              m.telegram_user_id::text as participant,
              case when m.source_type='SELF_SERVICE' then 'organic'
                when p.plan='full' then 'full' when p.installment=1 then 'first' else 'second' end as kind
            from focus_group_sale_notices n
            join focus_group_payment_intents p on p.id=n.intent_id
            join focus_group_members m on m.id=p.member_id
            left join focus_group_sales_managers sm on sm.id=m.sales_manager_id
            where m.bot_key=${scope.botKey} and n.delivered_at is null and fg_sale_notice_eligible(p.id)
              and (n.last_attempt_at is null or n.last_attempt_at < now() - interval '3 minutes')
            order by p.captured_at,n.intent_id limit 1 for update of n,m skip locked
          `);
          const notice = pending.rows[0];
          if (!notice) return;
          const eligible = await tx.execute(
            sql`select 1 where fg_sale_notice_eligible(${notice.id}::uuid)`,
          );
          if (!eligible.rows.length) return;
          const chat =
            notice.kind === "organic"
              ? validated.destination.chatId
              : notice.manager;
          if (!chat) throw new Error("fg_sale_notice_destination_missing");
          await tx.execute(sql`update focus_group_sale_notices set last_attempt_at=clock_timestamp()
            where intent_id=${notice.id}::uuid`);
          try {
            await sendFocusGroupSaleNotice(
              { ...validated.destination, promoToken: destination.promoToken },
              chat,
              notice.participant,
              notice.kind,
            );
          } catch {
            return;
          }
          await tx.execute(sql`update focus_group_sale_notices set delivered_at=clock_timestamp()
            where intent_id=${notice.id}::uuid`);
        });
        await db.transaction(async (tx) => {
          const pending = await tx.execute<{
            id: string;
            manager: string;
            paid: boolean;
            publicName: string | null;
            contractRef: string | null;
            orders: number;
            rubles: string;
          }>(sql`
            select b.id, b.state='PAID_TO_MANAGER' as paid, m.telegram_user_id::text as manager, totals.orders, totals.rubles,
              case when mc.public_name_approved then mc.public_name end as "publicName", mc.contract_ref as "contractRef"
            from focus_group_payout_batches b join focus_group_sales_managers m on m.id=b.sales_manager_id
            left join focus_group_manager_contracts mc on mc.manager_id=m.id
            cross join lateral (select count(*)::integer as orders, (sum(i.commission_minor)/100)::bigint::text as rubles
              from focus_group_payout_items i where i.batch_id=b.id) totals
            where m.bot_key=${scope.botKey} and (
              (b.state='READY_FOR_PAYOUT' and b.staff_notice_at is null and
               (b.staff_attempt_at is null or b.staff_attempt_at < now() - interval '3 minutes'))
              or (b.state='PAID_TO_MANAGER' and b.manager_notice_at is null and
               (b.manager_attempt_at is null or b.manager_attempt_at < now() - interval '3 minutes')))
            order by b.created_at,b.id limit 1 for update of b skip locked`);
          const batch = pending.rows[0];
          if (!batch) return;
          await tx.execute(
            sql`update focus_group_payout_batches set ${batch.paid ? sql`manager_attempt_at` : sql`staff_attempt_at`}=clock_timestamp() where id=${batch.id}::uuid`,
          );
          try {
            if (batch.paid)
              await sendFocusGroupPaidConfirmation(
                destination.promoToken,
                batch.manager,
                batch.rubles,
              );
            else
              await sendFocusGroupPayoutNotice(
                validated.destination.staffToken,
                validated.destination.chatId,
                batch,
              );
          } catch {
            return;
          }
          await tx.execute(
            sql`update focus_group_payout_batches set ${batch.paid ? sql`manager_notice_at` : sql`staff_notice_at`}=clock_timestamp() where id=${batch.id}::uuid`,
          );
        });
        await db.transaction(async (tx) => {
          const pending = await tx.execute<{
            member_id: string;
            recipient: string;
            manager_chat_id: string | null;
            participant: string;
            days: number;
            deadline: string;
            graceEnds: string;
          }>(sql`
            select r.member_id,r.recipient,p.manager_chat_id::text,p.telegram_user_id::text as participant,r.days_before as days,
              to_char(p.deadline at time zone 'Europe/Moscow','DD.MM.YYYY HH24:MI') as deadline,
              to_char((p.deadline + interval '72 hours') at time zone 'Europe/Moscow','DD.MM.YYYY HH24:MI') as "graceEnds"
            from focus_group_installment_reminders r join focus_group_pending_installments p using(member_id)
            where p.bot_key=${scope.botKey} and r.delivered_at is null
              and fg_reminder_stage(p.deadline,now())=r.days_before and now() <= p.deadline + interval '72 hours'
              and (r.last_attempt_at is null or r.last_attempt_at<now()-interval '3 minutes')
            order by p.deadline,r.member_id,r.recipient limit 1 for update of r skip locked`);
          const reminder = pending.rows[0];
          if (!reminder) return;
          const key = sql`member_id=${reminder.member_id}::uuid and recipient=${reminder.recipient} and days_before=${reminder.days}`;
          await tx.execute(
            sql`update focus_group_installment_reminders set last_attempt_at=clock_timestamp() where ${key}`,
          );
          const staff = reminder.recipient === "staff";
          try {
            await sendFocusGroupInstallmentReminder(
              staff ? validated.destination.staffToken : destination.promoToken,
              staff
                ? (reminder.manager_chat_id ?? validated.destination.chatId)
                : reminder.participant,
              reminder,
              globalThis.fetch,
              validated.destination.chatId,
            );
          } catch {
            return;
          }
          await tx.execute(
            sql`update focus_group_installment_reminders set delivered_at=clock_timestamp() where ${key}`,
          );
        });
        const inviteUrl = env.FOCUS_GROUP_CHAT_INVITE_URL;
        const deliveries = [
          {
            table: sql`focus_group_onboarding_requests`,
            queued: sql`r.requested_at`,
            send: (id: string) =>
              sendFocusGroupOnboardingInvite(destination.promoToken, id),
          },
          ...(inviteUrl
            ? [
                {
                  table: sql`focus_group_chat_invites`,
                  queued: sql`r.queued_at`,
                  send: (id: string, deadline: string | null) =>
                    sendFocusGroupChatInvite(
                      destination.promoToken,
                      id,
                      inviteUrl,
                      deadline,
                    ),
                },
              ]
            : []),
        ];
        for (const delivery of deliveries)
          await db.transaction(async (tx) => {
            const pending = await tx.execute<{
              member_id: string;
              chat_id: string;
              deadline: string | null;
            }>(sql`
            select r.member_id, m.telegram_user_id::text as chat_id,
              to_char(p.deadline at time zone 'Europe/Moscow','DD.MM.YYYY HH24:MI') as deadline
            from ${delivery.table} r
            join focus_group_members m on m.id = r.member_id
            left join focus_group_pending_installments p on p.member_id=m.id
            where r.delivered_at is null and m.bot_key = ${scope.botKey}
              and fg_installments_current(m.id,now())
              and (r.last_attempt_at is null or r.last_attempt_at < now() - interval '3 minutes')
            order by ${delivery.queued}, r.member_id limit 1 for update of r,m skip locked
          `);
            const request = pending.rows[0];
            if (!request) return;
            // Recheck after acquiring the member lock shared with provider refunds.
            const eligible = await tx.execute(
              sql`select 1 where fg_installments_current(${request.member_id}::uuid,clock_timestamp())`,
            );
            if (!eligible.rows.length) return;
            await tx.execute(sql`update ${delivery.table} set last_attempt_at=clock_timestamp()
            where member_id=${request.member_id}::uuid`);
            try {
              await delivery.send(request.chat_id, request.deadline);
            } catch {
              return;
            }
            await tx.execute(sql`update ${delivery.table} set delivered_at=clock_timestamp()
            where member_id=${request.member_id}::uuid`);
          });
      }
      if (Date.now() >= reconcileAfter) {
        await db.execute(sql`select lm_reconcile_commissions(50)`);
        reconcileAfter = Date.now() + 30_000;
      }
      // Retain a short lease on failed sends. A crashed process relinquishes it automatically.
      // Compare the lease when acknowledging so a recovered worker cannot acknowledge a new claim.
      await support?.notifyNext();
      for (let i = 0; i < 10; i++) {
        const batch = await db.execute<
          LmEvent & { id: string; lease: string }
        >(sql`
          with next as (
            select e.id from lm_events e
             where ${allowedKinds} and delivered_at is null and (claimed_at is null or claimed_at < now() - interval '3 minutes')
               and (e.kind <> 'promo_accrued' or exists (
                 select 1 from lm_commissions_log credit join partners_lm_temp owner on owner.id=credit.partner_id
                 where credit.transaction_id=e.request_id and owner.tg_user_id=e.tg_user_id and owner.bot_key=${scope.botKey}
               ))
             order by created_at, id for update skip locked limit 1
          )
          update lm_events e set claimed_at = clock_timestamp() from next where next.id = e.id
          returning e.id, e.kind, e.tg_user_id::text, e.request_id,
            case when e.kind='promo_accrued' then e.payload || coalesce((
              select jsonb_build_object('first_payment', not exists (
                select 1 from lm_commissions_log prior where prior.partner_id=l.partner_id
                  and (prior.date_created,prior.transaction_id)<(l.date_created,l.transaction_id)
              ), 'status',p.status) || case when l.focus_group_payment_id is not null then
                jsonb_build_object('focus_group', true, 'balance', (
                  select coalesce(sum(v.amount),0) from lm_commission_positions v
                  where v.partner_id=p.id and v.payment_status<>'PAID' and v.refunded_at is null
                )) else '{}'::jsonb end
              from lm_commissions_log l join partners_lm_temp p on p.id=l.partner_id
              where l.transaction_id=e.request_id and p.tg_user_id=e.tg_user_id and p.bot_key=${scope.botKey}
            ), '{}'::jsonb) else e.payload end as payload,
            e.claimed_at::text as lease
        `);
        const event = batch.rows[0];
        if (!event) return;
        await db.transaction(async (tx) => {
          // Erasure can cancel a leased notification before transport begins.
          // Serialize delivery with deletion so that a committed erasure wins.
          const current = await tx.execute(sql`select id from lm_events
            where id = ${event.id}::uuid and claimed_at = ${event.lease}::timestamptz
            and delivered_at is null for update`);
          if (!current.rows.length) return;
          await deliverLmEvent(event, destination);
          await tx.execute(sql`update lm_events set delivered_at = now()
            where id = ${event.id}::uuid`);
        });
      }
    },
  };
}
