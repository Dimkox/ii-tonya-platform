import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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

it("keeps a new commission out of both ordinary and final payout without losing it at termination", async () => {
  const db = cluster.db;
  const tg = randomInt(100_000, 900_000);
  const fields = JSON.stringify({
    full_name: "Тестовый партнёр",
    inn: "500100732259",
    region: "Москва",
    email: "test@example.org",
    phone: "+79001112233",
    tax_status: "SELF_EMPLOYED_NPD",
  });
  await db.execute(sql`select lm_consent(${tg}::bigint,'promo')`);
  const request = (
    await db.execute<{ id: string }>(
      sql`select lm_submit_contract(${tg}::bigint,${fields}::jsonb) id`,
    )
  ).rows[0]!.id;
  await db.execute(
    sql`select lm_upload_scan(${tg}::bigint,${request}::uuid,'test-file','document')`,
  );
  await db.execute(
    sql`select lm_decide_contract(${request}::uuid,'approve',null,9002)`,
  );
  const residents: string[] = [];
  for (let n = 0; n < 11; n++) residents.push(await cluster.createUser());
  // Synthetic ledger entries isolate withdrawal timing from provider ingestion.
  for (const [i, resident] of residents.entries()) {
    await db.execute(sql`insert into lm_commissions_log(partner_id,resident_user_id,wave_intent_id,date_created)
      select id,${resident}::uuid,gen_random_uuid(),clock_timestamp()-(${i < 9 ? 31 : 1} * interval '24 hours')
      from partners_lm_temp where tg_user_id=${tg}`);
  }
  const profile = () =>
    db
      .execute<{ p: { available: number; balance: number; status: string } }>(
        sql`select lm_profile(${tg}::bigint) p`,
      )
      .then((x) => x.rows[0]!.p);
  const details = JSON.stringify({
    account: "12345678901234567890",
    bank: "Тестовый банк",
  });
  const payout = (final: boolean) =>
    db
      .execute<{ id: string | null }>(
        sql`select lm_request_payout(${tg}::bigint,${details}::jsonb,${final}) id`,
      )
      .then((x) => x.rows[0]!.id);
  expect(await profile()).toMatchObject({
    available: 9000,
    balance: 11000,
    status: "CONTRACTED",
  });
  expect(await payout(false)).toBeNull();
  expect(await payout(true)).toBeNull();
  expect(await profile()).toMatchObject({
    available: 9000,
    balance: 11000,
    status: "CONTRACTED",
  });
  const reserved = await db.execute(
    sql`select 1 from lm_commissions_log where resident_user_id=${residents[10]}::uuid and payout_batch_id is not null`,
  );
  expect(reserved.rows).toHaveLength(0);
  // Ten mature entries now cross the ordinary threshold; the eleventh stays unreserved.
  await db.execute(sql`update lm_commissions_log set date_created=clock_timestamp()-interval '720 hours'
    where resident_user_id=${residents[9]}::uuid`);
  const ordinary = await payout(false);
  expect(ordinary).toBeTruthy();
  const reservedRows = await db.execute<{
    resident: string;
  }>(sql`select resident_user_id::text resident
    from lm_commissions_log where payout_batch_id=${ordinary}::uuid`);
  expect(reservedRows.rows.map((r) => r.resident).sort()).toEqual(
    residents.slice(0, 10).sort(),
  );
  expect(await profile()).toMatchObject({
    available: 0,
    balance: 11000,
    pending: 1000,
  });
  expect(
    (
      await db.execute(
        sql`select lm_decide_payout(${ordinary}::uuid,'approve',null,9002) ok`,
      )
    ).rows[0]?.ok,
  ).toBe(true);
  expect(
    (await db.execute(sql`select lm_mark_paid(${ordinary}::uuid,9002) ok`))
      .rows[0]?.ok,
  ).toBe(true);
  expect(await payout(true)).toBeNull();
  await db.execute(sql`update lm_commissions_log set date_created=clock_timestamp()-interval '720 hours'
    where resident_user_id=${residents[10]}::uuid`);
  const final = await payout(true);
  expect(final).toBeTruthy();
  expect(
    (
      await db.execute(
        sql`select amount_requested::int as amount from lm_payout_requests where request_id=${final}::uuid`,
      )
    ).rows[0]?.amount,
  ).toBe(1000);
});
