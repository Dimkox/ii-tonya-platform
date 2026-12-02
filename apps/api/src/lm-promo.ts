import { sql, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "@ii-tonya/db";
import {
  lmDialog,
  type LmDialog,
  type LmInput,
  type LmProfile,
  type LmResult,
} from "./lm-promo-dialog.js";

export function createLmPromo(
  db: DrizzleDb,
  contractUrl?: string,
  cardFormLink?: (tg: string, final: boolean) => string,
) {
  return async (input: LmInput): Promise<LmResult | null> => {
    const uid = input.telegramUserId,
      bot = input.botId;
    return db.transaction(async (tx) => {
      // Share the privacy eraser's lock before reading or writing a questionnaire.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"lm-erasure:" + uid},0))`,
      );
      // Serialize concurrent field replies, retries, and cancellation for the same private chat.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"lm:" + bot + ":" + uid},0))`,
      );
      const state = await tx.execute<{
        step: string;
        attempts: number;
        draft: Record<string, string>;
      }>(sql`
        select step, attempts, draft from lm_promo_dialogs where bot_id=${bot} and tg_user_id=${uid}::bigint`);
      const prior = state.rows[0];
      const replay = await tx.execute<{ continue_enrollment: boolean }>(
        sql`select continue_enrollment from lm_promo_updates where bot_id=${bot} and update_id=${input.updateId}`,
      );
      if (replay.rows[0]) {
        // Resume normal registration if it failed after LM attribution committed.
        return replay.rows[0].continue_enrollment
          ? { kind: "continue", text: "/start" }
          : { kind: "duplicate" };
      }
      const d: LmDialog = prior
        ? { ...prior, draft: { ...prior.draft } }
        : { step: "idle", attempts: 0, draft: {} };
      const value = async <T>(query: SQL): Promise<T> =>
        (await tx.execute<{ value: T }>(query)).rows[0]!.value;
      // Preview and confirmation both resolve the current partner under the erasure lock.
      const lastPaid = sql`select r.request_id, r.recipient_details_snapshot as details
        from lm_payout_requests r join partners_lm_temp p on p.id=r.partner_id
        where p.is_current and p.status='CONTRACTED' and p.tg_user_id=${uid}::bigint
          and r.status='PAID'
        order by r.processed_at desc, r.request_id desc limit 1`;
      const validAccount = sql`details->>'account' ~ '^[0-9]{20}$'
        and length(trim(details->>'bank')) between 1 and 160`;
      const result = await lmDialog(
        input,
        d,
        {
          ...(cardFormLink
            ? { cardFormLink: (final: boolean) => cardFormLink(uid, final) }
            : {}),
          profile: () =>
            value<LmProfile | null>(
              sql`select lm_profile(${uid}::bigint) as value`,
            ),
          consent: () =>
            value<LmProfile | null>(
              sql`select lm_consent(${uid}::bigint,${input.botKey}) as value`,
            ),
          attribute: (code) =>
            value<boolean>(
              sql`select lm_attribute(${uid}::bigint,${code},${input.botKey}) as value`,
            ),
          submit: (fields) =>
            value<string | null>(
              sql`select lm_submit_contract(${uid}::bigint,${JSON.stringify(fields)}::jsonb) as value`,
            ),
          upload: (id, media) =>
            value<boolean>(
              sql`select lm_upload_scan(${uid}::bigint,${id}::uuid,${media.fileId},${media.kind}) as value`,
            ),
          previousAccount: () =>
            value<{ id: string; suffix: string } | null>(sql`select (
              select jsonb_build_object('id',request_id,'suffix',right(details->>'account',4))
              from (${lastPaid}) paid where ${validAccount}
            ) as value`),
          reuseAccount: (id, terminate) =>
            value<string | null>(sql`select (
              select lm_request_payout(${uid}::bigint,details,${terminate})
              from (${lastPaid}) paid where request_id=${id}::uuid and ${validAccount}
            ) as value`),
          payout: (details, terminate) =>
            value<string | null>(
              sql`select lm_request_payout(${uid}::bigint,${JSON.stringify(details)}::jsonb,${terminate}) as value`,
            ),
          help: (fields) =>
            value<string | null>(
              sql`select lm_help(${uid}::bigint,${JSON.stringify(fields)}::jsonb) as value`,
            ),
        },
        contractUrl,
      );
      if (d.step !== "idle") {
        await tx.execute(sql`insert into lm_promo_dialogs(bot_id,tg_user_id,step,attempts,draft)
          values(${bot},${uid}::bigint,${d.step},${d.attempts},${JSON.stringify(d.draft)}::jsonb)
          on conflict(bot_id,tg_user_id) do update set step=excluded.step,attempts=excluded.attempts,draft=excluded.draft`);
      } else if (prior) {
        await tx.execute(
          sql`delete from lm_promo_dialogs where bot_id=${bot} and tg_user_id=${uid}::bigint`,
        );
      }
      if (result)
        await tx.execute(
          sql`insert into lm_promo_updates(bot_id,update_id,continue_enrollment) values(${bot},${input.updateId},${result.kind === "continue"})`,
        );
      return result;
    });
  };
}
