import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { drainFocusGroupInstallmentReceipt } from "../../apps/api/src/focus-group-installment-receipt.js";
import { focusGroupPartnerName } from "../../apps/api/src/focus-group-contacts.js";
import { seedClientConsent } from "../../packages/db/src/testkit/client-consent.js";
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

it("queues only newly captured second installments for the participant and preserves a delivery decision on replay", async () => {
  const member = randomUUID();
  const payer = await database.createUser();
  const second = randomUUID();
  const historical = randomUUID();
  const register = async (id: string, chat: number) => {
    await database.db
      .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type)
      values (${id},'receipt-test',${chat},'SELF_SERVICE')`);
    await database.db
      .execute(sql`insert into focus_group_payment_intents(member_id,payer_user_id,installment,
      plan,amount_minor,expires_at,provider_payment_id,captured_at)
      values(${id},${payer},1,'split',2500000,now()+interval '1 day',${randomUUID()},now()-interval '1 hour')`);
  };
  await register(member, 702101);
  await register(historical, 702102);
  const historyPayment = randomUUID();
  await database.db
    .execute(sql`insert into focus_group_payment_intents(id,member_id,payer_user_id,installment,
    plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values(${second},${member},${payer},2,'split',2500000,now()+interval '1 day',${second},null),
          (${historyPayment},${historical},${payer},2,'split',2500000,now()+interval '1 day',${historyPayment},now())`);
  const status = async (id: string) =>
    (
      await database.db
        .execute(sql`select to_jsonb(p)->>'second_receipt_status' as status
    from focus_group_payment_intents p where id=${id}::uuid`)
    ).rows[0]?.status;
  expect(await status(second)).toBeNull();
  await database.db.execute(
    sql`update focus_group_payment_intents set captured_at=clock_timestamp() where id=${second}`,
  );
  expect(await status(second)).toBe("pending");
  await database.db
    .execute(sql`update focus_group_payment_intents set second_receipt_status='sent',
    second_receipt_due_at=null where id=${second}`);
  await database.db
    .execute(sql`update focus_group_payment_intents set captured_at=captured_at
    where id in (${second},${historyPayment})`);
  expect(await status(second)).toBe("sent");
  expect(await status(historyPayment)).toBeNull();
});

it("binds a manually signed contract to the registered manager and exposes only an expressly authorized name", async () => {
  const scope = "contract-" + randomUUID();
  const manager = randomUUID();
  const member = randomUUID();
  await database.db
    .execute(sql`insert into focus_group_sales_managers(id,bot_key,telegram_user_id)
    values (${manager},${scope},790101)`);
  await database.db
    .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type,sales_manager_id,source_code)
    select ${member},bot_key,790102,'MANAGER',id,promo_code from focus_group_sales_managers where id=${manager}`);
  expect(
    (
      await database.db.execute(
        sql`select to_regclass('public.focus_group_manager_contracts') is not null as available`,
      )
    ).rows[0]?.available,
  ).toBe(true);
  await database.db
    .execute(sql`insert into focus_group_manager_contracts(manager_id,full_name,inn,signed_on,contract_ref)
    values (${manager},'Тестовый Менеджер','770000000000',current_date,'TEST-545')`);
  const visible = () =>
    focusGroupPartnerName(
      database.db,
      { botKey: scope, messagingConsentPolicyVersion: "client-messaging-v1" },
      "790102",
    );
  expect(await visible()).toBeNull();
  await database.db
    .execute(sql`update focus_group_manager_contracts set public_name='Имя для показа',public_name_approved=true
    where manager_id=${manager}`);
  expect(await visible()).toBe("Имя для показа");
  await expect(
    database.db
      .execute(sql`update focus_group_manager_contracts set public_name_approved=false
    where manager_id=${manager}`),
  ).rejects.toThrow();
});

let receiptFixture = 703100;
it.each([
  ["MANAGER", "success"],
  ["LEAD_MANAGER", "rate limit"],
  ["SELF_SERVICE", "success"],
  ["SELF_SERVICE", "refund first"],
  ["SELF_SERVICE", "refund second"],
  ["SELF_SERVICE", "unknown"],
  ["SELF_SERVICE", "consent unavailable"],
  ["SELF_SERVICE", "private chat blocked"],
] as const)(
  "delivers a scoped second-installment receipt for %s with %s",
  async (source, scenario) => {
    const chat = String(++receiptFixture);
    const payer = await database.createUser();
    const member = randomUUID();
    const scope = {
      botKey: "receipt-" + randomUUID(),
      messagingConsentPolicyVersion: "client-messaging-v1",
    };
    const manager = source === "MANAGER" ? randomUUID() : null;
    const lead = source === "LEAD_MANAGER" ? randomUUID() : null;
    const code = manager
      ? "MP_FG_TEST"
      : lead
        ? "LM_111_AAAAAAAAAAAAAAAA"
        : null;
    if (manager)
      await database.db
        .execute(sql`insert into focus_group_sales_managers(id,bot_key,telegram_user_id,promo_code)
    values(${manager},${scope.botKey},703200,${code})`);
    if (lead)
      await database.db
        .execute(sql`insert into partners_lm_temp(id,bot_key,tg_user_id,promo_code,consent_pd_given)
    values(${lead},${scope.botKey},703201,${code},true)`);
    await database.db
      .execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id,status)
    values(${payer},'telegram',${scope.botKey},${chat},${chat},'active')`);
    if (scenario !== "consent unavailable")
      await seedClientConsent(database.db, payer, "client_messaging");
    await database.db
      .execute(sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type,sales_manager_id,lead_manager_id,source_code)
    values(${member},${scope.botKey},${chat},${source},${manager},${lead},${code})`);
    const second = randomUUID();
    await database.db
      .execute(sql`insert into focus_group_payment_intents(id,member_id,payer_user_id,installment,
    plan,amount_minor,expires_at,provider_payment_id,captured_at)
    values(${randomUUID()},${member},${payer},1,'split',2500000,now()+interval '1 day',${randomUUID()},now()-interval '1 hour'),
      (${second},${member},${payer},2,'split',2500000,now()+interval '1 day',${second},null)`);
    await database.db.execute(
      sql`update focus_group_payment_intents set captured_at=clock_timestamp() where id=${second}`,
    );
    const sent = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          chat_id: chat,
          protect_content: true,
          text: expect.stringContaining("Второй платёж 25 000 ₽ получен"),
        });
        return Response.json({
          ok: true,
          result: {
            message_id: 11,
            chat: { type: "private", id: Number(chat) },
          },
        });
      });
    const drain = () =>
      drainFocusGroupInstallmentReceipt(database.db, scope, randomUUID());
    try {
      if (scenario === "refund first" || scenario === "refund second") {
        await database.db
          .execute(sql`select fg_record_provider_refund(provider_payment_id,${randomUUID()},2500000,clock_timestamp())
        from focus_group_payment_intents where member_id=${member} and installment=${scenario === "refund first" ? 1 : 2}`);
      }
      if (scenario === "unknown")
        sent.mockRejectedValueOnce(new Error("network outcome unknown"));
      if (scenario === "private chat blocked")
        sent.mockResolvedValueOnce(
          Response.json({ ok: false, error_code: 403 }, { status: 403 }),
        );
      if (scenario === "rate limit") {
        sent.mockResolvedValueOnce(
          Response.json(
            { ok: false, error_code: 429, parameters: { retry_after: 120 } },
            { status: 429 },
          ),
        );
        await drain();
        await drain();
        expect(sent).toHaveBeenCalledTimes(1);
        expect(
          (
            await database.db
              .execute(sql`select second_receipt_due_at>now()+interval '110 seconds' as delayed
        from focus_group_payment_intents where id=${second}`)
          ).rows[0]?.delayed,
        ).toBe(true);
        await database.db.execute(
          sql`update focus_group_payment_intents set second_receipt_due_at=now() where id=${second}`,
        );
      }
      await Promise.all([drain(), drain()]);
      await drain();
      const suppressed =
        scenario === "refund first" ||
        scenario === "refund second" ||
        scenario === "consent unavailable";
      expect(sent).toHaveBeenCalledTimes(
        suppressed ? 0 : scenario === "rate limit" ? 2 : 1,
      );
      expect(
        (
          await database.db
            .execute(sql`select second_receipt_status as status from focus_group_payment_intents
      where id=${second}`)
        ).rows[0]?.status,
      ).toBe(
        suppressed || scenario === "private chat blocked"
          ? "unavailable"
          : scenario === "unknown"
            ? "unknown"
            : "sent",
      );
    } finally {
      sent.mockRestore();
    }
  },
);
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
