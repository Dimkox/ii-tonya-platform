import { createLmCards, lmCardUrl } from "./lm-cards.js";
import { sql } from "drizzle-orm";
import type { RuntimeConfig } from "@ii-tonya/config";
import type { DrizzleDb } from "@ii-tonya/db";
import type { LmStaffCapability } from "./routes/lm-staff.js";
import {
  deliverLmEvent,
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
  let reconcileAfter = 0;
  return {
    ...(validated
      ? {
          staff: {
            ...validated.staff,
            ...(cards ? { cardFormUrl: lmCardUrl } : {}),
          },
        }
      : {}),
    ...(cards ? { cards } : {}),
    async drain() {
      if (Date.now() >= reconcileAfter) {
        await db.execute(sql`select lm_reconcile_commissions(50)`);
        reconcileAfter = Date.now() + 30_000;
      }
      // Retain a short lease on failed sends. A crashed process relinquishes it automatically.
      // Compare the lease when acknowledging so a recovered worker cannot acknowledge a new claim.
      for (let i = 0; i < 10; i++) {
        const batch = await db.execute<
          LmEvent & { id: string; lease: string }
        >(sql`
          with next as (
            select id from lm_events
             where ${allowedKinds} and delivered_at is null and (claimed_at is null or claimed_at < now() - interval '3 minutes')
             order by created_at, id for update skip locked limit 1
          )
          update lm_events e set claimed_at = clock_timestamp() from next where next.id = e.id
          returning e.id, e.kind, e.tg_user_id::text, e.request_id,
            case when e.kind='promo_accrued' then e.payload || coalesce((
              select jsonb_build_object('first_payment', not exists (
                select 1 from lm_commissions_log prior where prior.partner_id=l.partner_id
                  and (prior.date_created,prior.transaction_id)<(l.date_created,l.transaction_id)
              ), 'status',p.status)
              from lm_commissions_log l join partners_lm_temp p on p.id=l.partner_id
              where l.transaction_id=e.request_id and p.tg_user_id=e.tg_user_id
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
