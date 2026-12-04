import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../packages/db/src/testkit/postgres.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await startTestPostgres();
  await database.migrate();
}, 120_000);
afterAll(async () => {
  await database?.stop();
});

it("stores an eighteen-calendar-month coupon for the paying focus group member only", async () => {
  const payer = randomUUID();
  const ordinary = randomUUID();
  const member = randomUUID();
  await database.db.execute(
    sql`insert into users(id) values (${payer}),(${ordinary})`,
  );
  await database.db
    .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type)
    values (${member},'test-focus-group',450001,'SELF_SERVICE')`);
  await database.db
    .execute(sql`insert into focus_group_payment_intents(member_id,payer_user_id,
    installment,plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values (${member},${payer},1,'full',4800000,'2026-12-25','test-fg-benefits-payment','2026-12-10')`);
  for (const [owner, expected] of [
    [payer, "2028-08-28"],
    [ordinary, "2027-04-14"],
  ] as const) {
    const order = randomUUID();
    await database.db
      .execute(sql`insert into client_paid_orders(id,user_id,package_code,
      policy_version,currency,price_minor,units,coupon_grant_minor,mode,idempotency_key,created_at)
      values (${order},${owner},'start','client_paid_v1','RUB',499900,500,999800,'live',${order},'2027-02-28T11:00:00Z')`);
    if (owner === ordinary) {
      await expect(
        database.db.execute(sql`insert into client_coupon_grants
        (order_id,user_id,amount_minor,captured_at,expires_at)
        values (${order},${owner},999800,'2027-02-28T12:00:00Z','2028-08-28T12:00:00Z')`),
      ).rejects.toMatchObject({
        cause: { code: "23514", message: "client coupon expiry mismatch" },
      });
    }
    const grant = await database.db.execute<{
      expiry: string;
    }>(sql`insert into client_coupon_grants
      (order_id,user_id,amount_minor,captured_at,expires_at)
      values (${order},${owner},999800,'2027-02-28T12:00:00Z','2027-04-14T12:00:00Z')
      returning to_char(expires_at at time zone 'UTC','YYYY-MM-DD') as expiry`);
    expect(grant.rows[0]?.expiry).toBe(expected);
  }
});

it("evaluates installments and refunds as of the grant date", async () => {
  const payer = randomUUID();
  const member = randomUUID();
  const second = randomUUID();
  await database.db.execute(sql`insert into users(id) values (${payer})`);
  await database.db
    .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type)
    values (${member},'test-focus-group',450002,'SELF_SERVICE')`);
  await database.db
    .execute(sql`insert into focus_group_payment_intents(member_id,payer_user_id,
    installment,plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values (${member},${payer},1,'split',2500000,'2026-12-25','test-benefit-first','2026-12-10')`);
  const eligible = async (date: string) => {
    const result = await database.db.execute<{ allowed: boolean }>(
      sql`select fg_has_bonus_term(${payer}::uuid,${date}::timestamptz) as allowed`,
    );
    return result.rows[0]?.allowed;
  };
  expect(await eligible("2026-12-09")).toBe(false);
  expect(await eligible("2026-12-11")).toBe(true);
  expect(await eligible("2027-01-02")).toBe(false);
  await database.db
    .execute(sql`insert into focus_group_payment_intents(id,member_id,payer_user_id,
    installment,plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values (${second},${member},${payer},2,'split',2500000,'2026-12-31','test-benefit-second','2026-12-30')`);
  await database.db
    .execute(sql`insert into focus_group_refunds(provider_refund_id,intent_id,amount_minor,provider_created_at)
    values ('test-benefit-partial',${second},1000000,'2027-01-05'),
      ('test-benefit-remaining',${second},1500000,'2027-01-08')`);
  expect(await eligible("2027-01-02")).toBe(true);
  expect(await eligible("2027-01-06")).toBe(true);
  expect(await eligible("2027-01-09")).toBe(false);
});

it("requires a timely first capture for the same payer and retains the original grant date after a refund", async () => {
  const payer = randomUUID();
  const other = randomUUID();
  const member = randomUUID();
  const payment = randomUUID();
  await database.db.execute(
    sql`insert into users(id) values (${payer}),(${other})`,
  );
  await database.db
    .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type)
    values (${member},'test-focus-group',450003,'SELF_SERVICE')`);
  await database.db
    .execute(sql`insert into focus_group_payment_intents(id,member_id,payer_user_id,
    installment,plan,amount_minor,expires_at,provider_payment_id)
    values (${payment},${member},${payer},1,'full',4800000,'2026-12-25T21:00:00Z','test-benefit-owner')`);
  const eligible = async (owner: string, date: string) => {
    const result = await database.db.execute<{ allowed: boolean }>(
      sql`select fg_has_bonus_term(${owner}::uuid,${date}::timestamptz) as allowed`,
    );
    return result.rows[0]?.allowed;
  };
  expect(await eligible(payer, "2026-12-29")).toBe(false);
  await database.db.execute(
    sql`update focus_group_payment_intents set captured_at='2026-12-12' where id=${payment}`,
  );
  expect(await eligible(other, "2026-12-29")).toBe(false);
  await database.db
    .execute(sql`insert into focus_group_refunds(provider_refund_id,intent_id,amount_minor,provider_created_at)
    values ('test-benefit-full-refund',${payment},4800000,'2026-12-28T09:00:00Z')`);
  expect(await eligible(payer, "2026-12-28T08:59:59Z")).toBe(true);
  expect(await eligible(payer, "2026-12-28T09:00:00Z")).toBe(false);

  const lateMember = randomUUID();
  await database.db
    .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type)
    values (${lateMember},'test-focus-group',450004,'SELF_SERVICE')`);
  await database.db
    .execute(sql`insert into focus_group_payment_intents(member_id,payer_user_id,
    installment,plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values (${lateMember},${other},1,'full',4800000,'2026-12-25T21:00:00Z','test-benefit-late','2026-12-25T21:00:01Z')`);
  expect(await eligible(other, "2026-12-29")).toBe(false);
});
