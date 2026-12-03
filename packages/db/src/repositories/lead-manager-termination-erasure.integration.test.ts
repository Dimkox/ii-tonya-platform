import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  startExpertReferralTestDatabase,
  type ExpertReferralTestDatabase,
} from "../testkit/expert-referral.js";

let cluster: ExpertReferralTestDatabase;
beforeAll(async () => {
  cluster = await startExpertReferralTestDatabase();
}, 120_000);
afterAll(async () => {
  await cluster?.stop();
}, 120_000);

it("reconciles an already verified late fact before final payout and erases identifying data without marking unpaid money paid", async () => {
  const db = cluster.db;
  const tg = 8001;
  const profile = (
    await db.execute<{ p: { promo_code: string } }>(
      sql`select lm_consent(${tg},'promo') p`,
    )
  ).rows[0]!.p;
  const subject = await cluster.createUser();
  await db.execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id,status)
    values(${subject}::uuid,'telegram','promo','8001','8001','unresolved')`);
  await db.execute(
    sql`update channel_identities set status='active' where user_id=${subject}::uuid`,
  );
  expect(
    (
      await db.execute(
        sql`select has_lm_role from users where id=${subject}::uuid`,
      )
    ).rows[0]?.has_lm_role,
  ).toBe(true);
  const fields = {
    full_name: "Анна Иванова",
    inn: "500100732259",
    region: "Москва",
    email: "example@example.org",
    phone: "+79001112233",
    tax_status: "SELF_EMPLOYED_NPD",
  };
  const request = (
    await db.execute<{ id: string }>(
      sql`select lm_submit_contract(${tg},${JSON.stringify(fields)}::jsonb) id`,
    )
  ).rows[0]!.id;
  await db.execute(
    sql`select lm_upload_scan(${tg},${request}::uuid,'sensitive-file','document')`,
  );
  await db.execute(
    sql`select lm_decide_contract(${request}::uuid,'approve',null,9001)`,
  );
  const resident = await cluster.createUser();
  await db.execute(
    sql`select lm_attribute(8700,${profile.promo_code},'promo')`,
  );
  await db.execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id)
    values(${resident}::uuid,'telegram','promo','8700','8700')`);
  await db.execute(
    sql`insert into expert_promo_registrations(user_id) values(${resident}::uuid)`,
  );
  // Isolate final-withdrawal scheduling from the provider. The main integration
  // test exercises provider facts; this one supplies a verified but unposted fact
  // in the same shape emitted by the canonical evidence view.
  await db.execute(
    sql`create table lm_test_late_sources(payment_id uuid,resident uuid,source_kind text,paid_at timestamptz)`,
  );
  await db.execute(
    sql`alter view lm_verified_commission_sources rename to lm_original_sources`,
  );
  await db.execute(sql`create view lm_verified_commission_sources as
    select * from lm_original_sources union all select * from lm_test_late_sources`);
  await db.execute(
    sql`insert into lm_test_late_sources values(gen_random_uuid(),${resident}::uuid,'wave',clock_timestamp()-interval '31 days')`,
  );
  await db.execute(
    sql`insert into lm_promo_dialogs(bot_id,tg_user_id,step,draft) values('901',${tg},'test',${JSON.stringify(fields)}::jsonb)`,
  );
  const details = JSON.stringify({
    account: "12345678901234567890",
    bank: "Банк",
  });
  expect(
    (await db.execute(sql`select lm_profile(${tg})->>'balance' value`)).rows[0]
      ?.value,
  ).toBe("0");
  const batch = (
    await db.execute<{ id: string }>(
      sql`select lm_request_payout(${tg},${details}::jsonb,true) id`,
    )
  ).rows[0]!.id;
  expect(batch).toBeTruthy();
  expect(
    (
      await db.execute(
        sql`select amount_requested::int amount from lm_payout_requests where request_id=${batch}::uuid`,
      )
    ).rows[0]?.amount,
  ).toBe(1000);
  expect(
    (
      await db.execute(
        sql`select lm_decide_payout(${batch}::uuid,'approve',null,9002) ok`,
      )
    ).rows[0]?.ok,
  ).toBe(true);
  await db.execute(sql`select lm_erase(${tg},'promo')`);
  await db.execute(sql`select lm_erase(${tg},'promo')`);
  expect(
    (await db.execute(sql`select lm_profile(${tg}) p`)).rows[0]?.p,
  ).toBeNull();
  expect(
    (
      await db.execute(
        sql`select has_lm_role from users where id=${subject}::uuid`,
      )
    ).rows[0]?.has_lm_role,
  ).toBe(false);
  expect(
    (
      await db.execute(
        sql`select count(*)::int n from lm_promo_dialogs where tg_user_id=${tg}`,
      )
    ).rows[0]?.n,
  ).toBe(0);
  expect(
    (
      await db.execute(
        sql`select count(*)::int n from lm_events where tg_user_id=${tg}`,
      )
    ).rows[0]?.n,
  ).toBe(0);
  expect(
    (
      await db.execute(
        sql`select state,fields,file_id from lm_contract_requests where id=${request}::uuid`,
      )
    ).rows[0],
  ).toEqual({ state: "erased", fields: {}, file_id: null });
  expect(
    (
      await db.execute(
        sql`select status,recipient_details_snapshot,amount_requested::int amount from lm_payout_requests where request_id=${batch}::uuid`,
      )
    ).rows[0],
  ).toEqual({
    status: "ERASED_REVIEW",
    recipient_details_snapshot: {},
    amount: 1000,
  });
  expect(
    (await db.execute(sql`select lm_mark_paid(${batch}::uuid,9001) ok`)).rows[0]
      ?.ok,
  ).toBe(false);
});
