import { createHash, randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  lockClientConsentSubject,
  originalClientConsentSql,
  type DrizzleDb,
} from "@ii-tonya/db";

type Ticket = { id: string; question: string };
export type PromoSupportDelivery =
  "sent" | "definitely_not_sent" | "unknown" | { retryAfterSeconds: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function retryDeadline(outcome: PromoSupportDelivery | "unavailable") {
  if (typeof outcome !== "object") return sql`null`;
  const requested = outcome.retryAfterSeconds;
  const seconds =
    Number.isSafeInteger(requested) && requested >= 1 && requested <= 86400
      ? requested
      : 60;
  return sql`clock_timestamp() + make_interval(secs => ${seconds}::integer)`;
}

export function createPromoSupportStore(
  db: DrizzleDb,
  botKey: string,
  policyVersion: string,
) {
  const origin = "promo-support-open:" + botKey;
  const delivery = "promo-support-reply:" + botKey;
  const notice = "promo-support-notice:" + botKey;
  const authority = originalClientConsentSql(
    sql`ci.user_id`,
    "client_messaging",
  );
  const identity = sql`ci.provider='telegram' and ci.bot_key=${botKey} and ci.status='active'
    and ci.external_chat_id=ci.external_id and u.active and authority."policyVersion"=${policyVersion}`;
  // Bind the receipt to the original identity, private chat and exact consent.
  // A regrant or a rebound chat must not reveal an older conversation.
  const binding = (
    updateKey: SQL,
  ) => sql`substr(encode(digest(concat_ws(':',${updateKey},
    ci.id,ci.external_id,authority."decisionId"),'sha256'),'hex'),1,32)::uuid`;
  const visible = sql`from expert_promo_manager_questions q
    join webhook_inbox source on source.id=q.id and source.provider=${origin}
    join channel_identities ci on ci.user_id=q.user_id
    join users u on u.id=ci.user_id cross join lateral (${authority}) authority
    where q.status='open' and ${identity} and source.claim_id=${binding(sql`source.external_event_id`)}`;

  async function sendWithConsent(
    tx: Pick<DrizzleDb, "execute">,
    id: string,
    send: (chat: string) => Promise<PromoSupportDelivery>,
  ): Promise<PromoSupportDelivery | "unavailable"> {
    const subject = (
      await tx.execute<{ user_id: string }>(
        sql`select user_id from expert_promo_manager_questions where id=${id}::uuid`,
      )
    ).rows[0];
    if (!subject) return "unavailable";
    await lockClientConsentSubject(tx, subject.user_id);
    const recipient = (
      await tx.execute<{
        chat: string;
      }>(sql`select ci.external_chat_id as chat ${visible}
      and q.id=${id}::uuid for update of q for share of ci,u`)
    ).rows[0];
    if (!recipient) return "unavailable";
    try {
      return await send(recipient.chat);
    } catch {
      return "unknown";
    }
  }

  return {
    async open(input: {
      telegramUserId: string;
      updateId: number;
      question: string;
    }) {
      const { telegramUserId, updateId } = input;
      const question = input.question.trim();
      if (
        !/^[1-9]\d{0,15}$/u.test(telegramUserId) ||
        !Number.isSafeInteger(updateId) ||
        updateId < 0 ||
        question.length < 1 ||
        question.length > 3000 ||
        question.includes("\0")
      )
        return null;
      const updateKey = createHash("sha256")
        .update(String(updateId))
        .digest("hex");
      return db.transaction(async (tx) => {
        const subject = (
          await tx.execute<{
            id: string;
          }>(sql`select user_id as id from channel_identities
          where provider='telegram' and bot_key=${botKey} and external_id=${telegramUserId} and status='active'
          and external_chat_id=external_id`)
        ).rows[0];
        if (!subject) return null;
        await lockClientConsentSubject(tx, subject.id);
        const bound = (
          await tx.execute<{
            claim: string;
          }>(sql`select ${binding(sql`${updateKey}::text`)} as claim
          from channel_identities ci join users u on u.id=ci.user_id cross join lateral (${authority}) authority
          where ci.user_id=${subject.id}::uuid and ci.external_id=${telegramUserId} and ${identity}
          for share of ci,u`)
        ).rows[0];
        if (!bound) return null;
        const created = (
          await tx.execute<{
            id: string;
          }>(sql`insert into webhook_inbox(provider,external_event_id,status,claim_id)
          values(${origin},${updateKey},'complete',${bound.claim}::uuid)
          on conflict (provider,external_event_id) do nothing returning id`)
        ).rows[0];
        if (created) {
          await tx.execute(sql`insert into expert_promo_manager_questions(id,user_id,question)
            values(${created.id}::uuid,${subject.id}::uuid,${question})`);
          await tx.execute(sql`insert into webhook_inbox(provider,external_event_id,status,claim_id,lease_until)
            values(${notice},${created.id},'processing',gen_random_uuid(),clock_timestamp())`);
          return { id: created.id, created: true };
        }
        const previous = (
          await tx.execute<{
            id: string;
          }>(sql`select q.id from webhook_inbox source
          join expert_promo_manager_questions q on q.id=source.id where source.provider=${origin}
          and source.external_event_id=${updateKey} and source.claim_id=${bound.claim}::uuid
          and q.user_id=${subject.id}::uuid and q.question=${question}`)
        ).rows[0];
        return previous ? { id: previous.id, created: false } : null;
      });
    },
    async listOpen(after?: string | null) {
      if (after != null && !uuid.test(after))
        return { tickets: [], next: null };
      const rows = (
        await db.execute<Ticket>(sql`select q.id,q.question ${visible}
        ${after ? sql`and q.id>${after}::uuid` : sql``} order by q.id limit 11`)
      ).rows;
      const tickets = rows.slice(0, 10);
      return { tickets, next: rows[10] ? tickets[9]!.id : null };
    },
    async readOpen(id: string) {
      if (!uuid.test(id)) return null;
      return (
        (
          await db.execute<Ticket>(
            sql`select q.id,q.question ${visible} and q.id=${id}::uuid`,
          )
        ).rows[0] ?? null
      );
    },
    async notifyNext(
      send: (id: string) => Promise<PromoSupportDelivery>,
    ): Promise<PromoSupportDelivery | "empty"> {
      const fence = randomUUID();
      // The due-time index covers pending and retryable notices. A NULL deadline
      // fences a started send: the Bot API has no idempotency key for sendMessage.
      const item = (
        await db.execute<{ ticket: string }>(sql`with next as (
        select id from webhook_inbox where status='processing' and lease_until<=statement_timestamp()
          and provider=${notice} order by lease_until,id limit 1 for update skip locked
        ) update webhook_inbox w set lease_until=null,claim_id=${fence}::uuid,updated_at=clock_timestamp()
        from next where w.id=next.id returning w.external_event_id as ticket`)
      ).rows[0];
      if (!item) return "empty";
      return db.transaction(async (tx) => {
        const outcome = await sendWithConsent(tx, item.ticket, () =>
          send(item.ticket),
        );
        if (outcome !== "unknown") {
          const status =
            typeof outcome === "object"
              ? "processing"
              : outcome === "definitely_not_sent"
                ? "failed"
                : "complete";
          await tx.execute(sql`update webhook_inbox set status=${status},
            lease_until=${retryDeadline(outcome)},updated_at=clock_timestamp()
            where provider=${notice} and external_event_id=${item.ticket} and claim_id=${fence}::uuid`);
        }
        return outcome === "unavailable" ? "empty" : outcome;
      });
    },
    async reply(
      id: string,
      send: (chatId: string) => Promise<PromoSupportDelivery>,
    ): Promise<PromoSupportDelivery | "unavailable"> {
      if (!uuid.test(id)) return "unavailable";
      const fence = randomUUID();
      // Commit the fence before transport: a lost response or failed final commit
      // cannot cause a second send when Telegram retries the manager's update.
      const receipt =
        await db.execute(sql`insert into webhook_inbox(provider,external_event_id,status,claim_id)
        select ${delivery},q.id::text,'processing',${fence}::uuid ${visible} and q.id=${id}::uuid
        on conflict(provider,external_event_id) do update set status='processing',
        claim_id=excluded.claim_id,lease_until=null,updated_at=clock_timestamp() where webhook_inbox.status='failed'
          and (webhook_inbox.lease_until is null or webhook_inbox.lease_until<=statement_timestamp()) returning id`);
      if (!receipt.rows.length) return "unavailable";
      return db.transaction(async (tx) => {
        const outcome = await sendWithConsent(tx, id, send);
        if (outcome === "unavailable") return outcome;
        if (outcome === "sent") {
          await tx.execute(
            sql`update expert_promo_manager_questions set status='answered' where id=${id}::uuid`,
          );
        }
        if (outcome !== "unknown") {
          await tx.execute(sql`update webhook_inbox set status=${outcome === "sent" ? "complete" : "failed"},
            lease_until=${retryDeadline(outcome)},updated_at=clock_timestamp()
            where provider=${delivery} and external_event_id=${id} and claim_id=${fence}::uuid and status='processing'`);
        }
        return outcome;
      });
    },
  };
}
