import { sql } from "drizzle-orm";
import { formatExpertPromoShortCode } from "./expert-promo-short-code.js";
import type { DrizzleDb } from "../client.js";
import {
  captureClientConsentAuthority,
  lockClientConsentSubject,
} from "./client-consent-authority.js";

const courtesyGuideSlot = "waitlist:five-day-guide";

/** Telegram target resolved only from the promo bot's own active private chat. */
export interface ExpertPromoFunnelTarget {
  userId: string;
  chatId: string;
}

interface ExpertPromoTimerTarget extends ExpertPromoFunnelTarget {
  refCode: string;
  displayRefCode: string;
  referralCount: number;
}

/**
 * WAIT-T03..T06 funnel authority. Every send is claimed before transport
 * (at-most-once): a crash after claim leaves the row claimed, never resent.
 */
export class PostgresExpertPromoFunnelRepository {
  constructor(
    private readonly db: DrizzleDb,
    private readonly options: {
      botKey: string;
      messagingConsentPolicyVersion: string;
    },
  ) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(options.botKey))
      throw new Error("expert_promo_funnel_configuration_required");
  }

  private chat(userId: ReturnType<typeof sql>) {
    return sql`(select c.external_chat_id from channel_identities c where c.user_id=${userId} and c.provider='telegram' and c.bot_key=${this.options.botKey} and c.status='active' and c.external_chat_id=c.external_id order by c.id limit 1)`;
  }

  private async consented(
    tx: Pick<DrizzleDb, "execute">,
    userId: string,
    chatId: string,
  ) {
    await lockClientConsentSubject(tx, userId);
    return (
      (await captureClientConsentAuthority(tx, {
        subjectId: userId,
        botKey: this.options.botKey,
        chatId,
        externalUserId: chatId,
        messagingPolicyVersion: this.options.messagingConsentPolicyVersion,
      })) !== undefined
    );
  }

  /** A five-day offer can enqueue the same one-time guide as two referrals. */
  async requestOfferedGuide(scope: {
    botKey: string;
    telegramUserId: string;
    chatId: string;
  }): Promise<"queued" | "delivered" | "unavailable"> {
    const { botKey, telegramUserId, chatId } = scope;
    if (botKey !== this.options.botKey || chatId !== telegramUserId)
      return "unavailable";
    return this.db.transaction(async (tx) => {
      const user = (
        await tx.execute<{ userId: string }>(sql`
        select c.user_id "userId" from channel_identities c
        join expert_promo_funnel_state f on f.user_id=c.user_id
        where c.provider='telegram' and c.bot_key=${botKey} and c.status='active'
          and c.external_chat_id=${chatId} and c.external_id=${telegramUserId}
          and f.gift_sent_at is not null
      `)
      ).rows[0];
      if (!user || !(await this.consented(tx, user.userId, chatId)))
        return "unavailable";
      const state = (
        await tx.execute<{ status: string }>(sql`
        select status from expert_promo_funnel_state
        where user_id=${user.userId}::uuid and not opt_out_ref
          and gift_sent_at >= message6_confirmed_at + interval '5 days'
        for share skip locked
      `)
      ).rows[0];
      if (!state) return "unavailable";
      if (state.status === "REFERRAL_ACTIVE")
        await tx.execute(sql`
          insert into expert_promo_guide_work(user_id,content_slot)
          values(${user.userId}::uuid,${courtesyGuideSlot}) on conflict(user_id) do nothing
        `);
      const work = (
        await tx.execute<{ status: string }>(sql`
        select status from expert_promo_guide_work where user_id=${user.userId}::uuid
      `)
      ).rows[0];
      if (work?.status === "delivered") return "delivered";
      if (work?.status === "waiting_content" || work?.status === "pending")
        return "queued";
      return "unavailable";
    });
  }

  /** Claim each earned or explicitly requested guide once before transport. */
  async claimGuideDeliveries(input: {
    contentSlot: string;
    limit: number;
  }): Promise<(ExpertPromoFunnelTarget & { courtesy?: boolean })[]> {
    if (!/^[A-Za-z0-9:_./-]{1,200}$/u.test(input.contentSlot))
      throw new Error("expert_promo_guide_content_invalid");
    const limit = Math.max(1, Math.min(50, Math.trunc(input.limit)));
    return this.db.transaction(async (tx) => {
      const rows = (
        await tx.execute<{
          userId: string;
          chatId: string | null;
          courtesy: boolean;
        }>(
          sql`select w.user_id "userId",${this.chat(sql`w.user_id`)} "chatId",
            w.content_slot=${courtesyGuideSlot} as courtesy
            from expert_promo_guide_work w join users u on u.id=w.user_id and u.active
            where w.status='waiting_content' and (w.content_slot<>${courtesyGuideSlot} or exists(
              select 1 from expert_promo_funnel_state f where f.user_id=w.user_id and not f.opt_out_ref
            ) or exists(select 1 from expert_promo_bonus_indications b where b.user_id=w.user_id))
            order by w.created_at,w.user_id limit ${limit} for update of w skip locked`,
        )
      ).rows;
      const claimed: (ExpertPromoFunnelTarget & { courtesy?: boolean })[] = [];
      for (const row of rows) {
        if (!row.chatId || !(await this.consented(tx, row.userId, row.chatId)))
          continue;
        if (row.courtesy) {
          // Opt-out may commit while the consent lock is being acquired.
          const eligible = await tx.execute(sql`
            select 1 from expert_promo_funnel_state f where f.user_id=${row.userId}::uuid
            and (not f.opt_out_ref or exists(
              select 1 from expert_promo_bonus_indications b where b.user_id=f.user_id
            )) for share of f skip locked
          `);
          if (!eligible.rows.length) continue;
        }
        await tx.execute(
          sql`update expert_promo_guide_work set status='pending',content_slot=${input.contentSlot} where user_id=${row.userId}::uuid and status='waiting_content'`,
        );
        claimed.push({
          userId: row.userId,
          chatId: row.chatId,
          ...(row.courtesy ? { courtesy: true } : {}),
        });
      }
      return claimed;
    });
  }

  /** T03: pdf_sent marker is guide_work.status='delivered'; funnel moves to WAITING_FOR_LAUNCH. */
  async markGuideDelivered(input: {
    userId: string;
    receipt: string;
  }): Promise<boolean> {
    if (!/^[A-Za-z0-9:_,.-]{1,200}$/u.test(input.receipt))
      throw new Error("expert_promo_guide_receipt_invalid");
    return this.db.transaction(async (tx) => {
      const done = (
        await tx.execute(
          sql`update expert_promo_guide_work set status='delivered',delivered_at=clock_timestamp(),delivery_receipt=${input.receipt} where user_id=${input.userId}::uuid and status='pending' returning user_id`,
        )
      ).rows.length;
      if (done)
        await tx.execute(
          sql`insert into expert_promo_funnel_state(user_id,status) values(${input.userId}::uuid,'WAITING_FOR_LAUNCH') on conflict(user_id) do update set status='WAITING_FOR_LAUNCH',last_interaction_at=clock_timestamp()`,
        );
      return done === 1;
    });
  }

  async pdfSent(userId: string): Promise<boolean> {
    const r = await this.db.execute<{ sent: boolean }>(
      sql`select exists(select 1 from expert_promo_guide_work where user_id=${userId}::uuid and status='delivered') sent`,
    );
    return r.rows[0]?.sent === true;
  }

  /** Record Telegram's text receipt without reopening a claimed send for retry. */
  async confirmFirstReminder(input: {
    userId: string;
    messageId: string;
  }): Promise<boolean> {
    if (!/^[1-9][0-9]{0,19}$/u.test(input.messageId)) return false;
    const result = await this.db.execute(sql`
      update expert_promo_funnel_state
      set message6_confirmed_at=coalesce(message6_confirmed_at,clock_timestamp()),
          message6_message_id=${input.messageId}
      where user_id=${input.userId}::uuid and message6_sent_at is not null
        and (message6_message_id is null or message6_message_id=${input.messageId})
      returning user_id
    `);
    return result.rows.length === 1;
  }

  /**
   * T04 timers: message 6 at 48h after code issue, gift 5d later. Each claim
   * rechecks status, opt-out, pdf_sent, count<2 and consent, then stamps the
   * marker before transport (at-most-once).
   */
  async claimTimer(input: {
    kind: "message6" | "gift";
    limit: number;
  }): Promise<ExpertPromoTimerTarget[]> {
    const limit = Math.max(1, Math.min(50, Math.trunc(input.limit)));
    const marker = sql.raw(
      input.kind === "message6" ? "message6_sent_at" : "gift_sent_at",
    );
    const age = sql.raw(
      input.kind === "message6" ? "interval '48 hours'" : "interval '5 days'",
    );
    return this.db.transaction(async (tx) => {
      const rows = (
        await tx.execute<{
          userId: string;
          chatId: string | null;
          refCode: string;
          shortNumber: number;
          referralCount: number;
        }>(
          sql`select f.user_id "userId",${this.chat(sql`f.user_id`)} "chatId",i.ref_code "refCode",i.short_number "shortNumber",(select count(*)::int from expert_promo_registrations r join users ru on ru.id=r.user_id and ru.active where r.referrer_user_id=f.user_id and r.counts_for_inviter is distinct from false) "referralCount" from expert_promo_funnel_state f join expert_promo_codes i on i.user_id=f.user_id join users u on u.id=f.user_id and u.active where f.status='REFERRAL_ACTIVE' and not f.opt_out_ref and f.${marker} is null and (${sql.raw(input.kind === "message6" ? "f.code_issued_at" : "f.message6_confirmed_at")})<=clock_timestamp()-${age} and not exists(select 1 from expert_promo_guide_work w where w.user_id=f.user_id and w.status='delivered') and (select count(*) from expert_promo_registrations r join users ru on ru.id=r.user_id and ru.active where r.referrer_user_id=f.user_id and r.counts_for_inviter is distinct from false)<2 order by f.code_issued_at,f.user_id limit ${limit} for update of f skip locked`,
        )
      ).rows;
      const claimed: ExpertPromoTimerTarget[] = [];
      for (const row of rows) {
        if (!row.chatId || !(await this.consented(tx, row.userId, row.chatId)))
          continue;
        await tx.execute(
          sql`update expert_promo_funnel_state set ${marker}=clock_timestamp() where user_id=${row.userId}::uuid and ${marker} is null`,
        );
        claimed.push({
          userId: row.userId,
          chatId: row.chatId,
          refCode: row.refCode,
          displayRefCode: formatExpertPromoShortCode(row.shortNumber),
          referralCount: row.referralCount,
        });
      }
      return claimed;
    });
  }

  /** T06: rows whose referral count changed since the last CRM sync. */
  async listCrmDue(limit: number) {
    const n = Math.max(1, Math.min(100, Math.trunc(limit)));
    return (
      await this.db.execute<{
        userId: string;
        firstName: string | null;
        gender: "female" | "male" | null;
        status: string;
        referralCount: number;
      }>(
        sql`select * from (select f.user_id "userId",f.first_name "firstName",f.gender,f.status,(select count(*)::int from expert_promo_registrations r join users ru on ru.id=r.user_id and ru.active where r.referrer_user_id=f.user_id and r.counts_for_inviter is distinct from false) "referralCount",f.crm_synced_referral_count synced from expert_promo_funnel_state f join users u on u.id=f.user_id and u.active) x where x.synced is distinct from x."referralCount" order by x."userId" limit ${n}`,
      )
    ).rows.map(({ userId, firstName, gender, status, referralCount }) => ({
      userId,
      firstName,
      gender,
      status,
      referralCount,
    }));
  }

  /** Idempotent: re-marking the same count is a no-op. */
  async markCrmSynced(input: { userId: string; referralCount: number }) {
    if (!Number.isSafeInteger(input.referralCount) || input.referralCount < 0)
      throw new Error("expert_promo_crm_count_invalid");
    const r = await this.db.execute(
      sql`update expert_promo_funnel_state set crm_synced_referral_count=${input.referralCount},crm_synced_at=clock_timestamp() where user_id=${input.userId}::uuid and crm_synced_referral_count is distinct from ${input.referralCount}::int returning user_id`,
    );
    return r.rows.length === 1;
  }
}
