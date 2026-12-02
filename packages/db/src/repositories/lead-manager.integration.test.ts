import { randomUUID } from "node:crypto";
import { expertResidencyPaymentEventSchema } from "@ii-tonya/contracts";
import { verifiedEventFixture } from "../../../integrations/src/expert-residency/verified-event.js";
import { PostgresExpertResidencyRepository } from "./expert-residency-repository.js";
import { PostgresExpertResidencyProviderInboxRepository } from "./expert-residency-provider-inbox-repository.js";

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

it("preserves consent, first-touch ownership and separate guest / contract authority", async () => {
  const db = cluster.db;
  const profile = async (id: number) =>
    (
      await db.execute<{
        p: { promo_code: string; status: string; clicks: number };
      }>(sql`select lm_profile(${id}::bigint) p`)
    ).rows[0]!.p;
  expect(await profile(1001)).toBeNull();
  await db.execute(
    sql`select lm_consent(1001,'promo'),lm_consent(1002,'promo')`,
  );
  const a = await profile(1001);
  expect(a.promo_code).toMatch(/^LM_1001_[0-9A-F]{16}$/u);
  // New enrollments activate an unresolved identity after ordinary promo consent.
  // Existing verified identities may instead be inserted as already active.
  for (const [partner, initial] of [
    [1001, "unresolved"],
    [1002, "active"],
  ] as const) {
    const subject = await cluster.createUser();
    await db.execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id,status)
      values(${subject}::uuid,'telegram','promo',${String(partner)},${String(partner)},${initial})`);
    if (initial === "unresolved") {
      expect(
        (
          await db.execute(
            sql`select has_lm_role from users where id=${subject}::uuid`,
          )
        ).rows[0]?.has_lm_role,
      ).toBe(false);
      await db.execute(
        sql`update channel_identities set status='active' where user_id=${subject}::uuid`,
      );
    }
    expect(
      (
        await db.execute(
          sql`select lm_status from users where id=${subject}::uuid`,
        )
      ).rows[0]?.lm_status,
    ).toBe("GUEST");
  }
  await db.execute(sql`select lm_consent(1001,'promo')`);
  expect((await profile(1001)).promo_code).toBe(a.promo_code);
  const b = await profile(1002);
  await db.execute(sql`select lm_attribute(1001,${a.promo_code},'promo')`);
  await db.execute(
    sql`select lm_attribute(3210,${a.promo_code.toLowerCase()},'promo')`,
  );
  await db.execute(sql`select lm_attribute(3210,${b.promo_code},'promo')`);
  expect((await profile(1001)).clicks).toBe(1);
  expect((await profile(1002)).clicks).toBe(0);
  expect(
    (await db.execute(sql`select lm_request_payout(1001,'{}',true) result`))
      .rows[0]?.result,
  ).toBeNull();
  const fields = {
    full_name: "Анна Иванова",
    inn: "500100732259",
    region: "Москва",
    email: "example@example.org",
    phone: "+79001112233",
    tax_status: "SELF_EMPLOYED_NPD",
  };
  const id = (
    await db.execute<{ id: string }>(
      sql`select lm_submit_contract(1001,${JSON.stringify(fields)}::jsonb) id`,
    )
  ).rows[0]!.id;
  expect(id).toBeTruthy();
  expect(
    (
      await db.execute(
        sql`select lm_decide_contract(${id}::uuid,'approve',null,5001) ok`,
      )
    ).rows[0]?.ok,
  ).toBe(false);
  await db.execute(
    sql`select lm_upload_scan(1001,${id}::uuid,'file-123','document')`,
  );
  await db.execute(
    sql`select lm_decide_contract(${id}::uuid,'approve',null,5001)`,
  );
  expect((await profile(1001)).status).toBe("CONTRACTED");
  expect(
    (
      await db.execute(
        sql`select lm_decide_contract(${id}::uuid,'reject','stale',5001) ok`,
      )
    ).rows[0]?.ok,
  ).toBe(false);
  expect(
    (await db.execute(sql`select lm_accrue(gen_random_uuid()) ok`)).rows[0]?.ok,
  ).toBe(false);
});

it("credits live residency once, reserves each payout once, closes after final payment and enforces cooldown", async () => {
  const db = cluster.db;
  const tg = 4002;
  const contractFields = {
    full_name: "Анна Иванова",
    inn: "500100732259",
    region: "Москва",
    email: "example@example.org",
    phone: "+79001112233",
    tax_status: "SELF_EMPLOYED_NPD",
  };
  const consent = (
    await db.execute<{ p: { promo_code: string } }>(
      sql`select lm_consent(${tg},'promo') p`,
    )
  ).rows[0]!.p;
  const profile = async () =>
    (
      await db.execute<{
        p: {
          balance: number;
          available: number;
          registrations: number;
          status: string;
        };
      }>(sql`select lm_profile(${tg}) p`)
    ).rows[0]!.p;
  const details = JSON.stringify({
    account: "12345678901234567890",
    bank: "Банк",
  });
  const payout = async (final: boolean) =>
    (
      await db.execute<{ id: string | null }>(
        sql`select lm_request_payout(${tg},${details}::jsonb,${final}) id`,
      )
    ).rows[0]!.id;
  await cluster.enableExpertReferralCommands();
  const sales = new PostgresExpertResidencyRepository(db);
  const inbox = new PostgresExpertResidencyProviderInboxRepository(db);
  const audit = await cluster.createAdminAudit({
    action: "expert_residency.tariff_create",
    objectId: randomUUID(),
  });
  const tariff = await sales.createTariffVersion({
    tariffKey: "test-" + randomUUID(),
    displayName: "Test",
    priceMinor: 50000n,
    durationSeconds: 86400,
    activeFrom: new Date(Date.now() - 1000),
    activeTo: new Date(Date.now() + 86400000),
    approvalId: audit.approvalId,
    adminSessionIdHash: audit.sessionIdHash,
  });
  const residents = 11;
  for (let n = 0; n < residents; n++) {
    const buyer = await cluster.createExpertIdentity();
    const external = String(7000 + n);
    await db.execute(
      sql`select lm_attribute(${external}::bigint,${consent.promo_code},'promo')`,
    );
    await db.execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id)
      values(${buyer.userId}::uuid,'telegram','promo',${external},${external})`);
    await db.execute(
      sql`insert into expert_promo_registrations(user_id) values(${buyer.userId}::uuid)`,
    );
    const order = await sales.createCheckoutOrder({
      expertId: buyer.expertId,
      tariffVersionId: tariff.id,
      providerDeadline: new Date(Date.now() + 3600000),
      idempotencyKey: randomUUID(),
    });
    const payment = "pay_" + randomUUID();
    const digest = "sha256:" + "a".repeat(64);
    await db.execute(sql`with attempt as (
      insert into expert_residency_payment_attempts(order_id,provider,provider_request_id,expected_amount_minor,currency,status,idempotency_key)
      values(${order.id}::uuid,'yookassa',${payment},50000,'RUB','pending',${randomUUID()}) returning id
    ) insert into expert_residency_provider_operations(command_id,order_id,payment_attempt_id,operation_kind,environment_mode,provider_object_id,amount_minor,request_digest,claim_digest,status)
    select gen_random_uuid(),${order.id}::uuid,id,'create_payment',${n === 0 ? "test" : "live"},${payment},50000,${digest},${digest},'pending' from attempt`);
    const event = verifiedEventFixture(
      expertResidencyPaymentEventSchema.parse({
        kind: "settled",
        provider: "yookassa",
        paymentId: payment,
        eventId: "evt_" + randomUUID(),
        orderId: order.id,
        amountMinor: "50000",
        currency: "RUB",
        occurredAt: new Date().toISOString(),
        payloadDigest: digest,
      }),
      {
        verificationId: "verify_" + randomUUID(),
        verifierKeyVersion: "fixture-v1",
        verifiedAt: new Date().toISOString(),
      },
    );
    await inbox.settle(event);
    await inbox.settle(event);
    expect((await profile()).balance).toBe(n * 1000);
  }
  expect((await profile()).registrations).toBe(residents);
  const notices =
    await db.execute(sql`select count(*)::int as sent, count(distinct e.request_id)::int as distinct_commissions
    from lm_events e join lm_commissions_log l on e.request_id=l.transaction_id
    where e.kind='promo_accrued' and e.tg_user_id=${tg} and (e.payload->>'amount')::numeric=l.amount`);
  expect(notices.rows[0]).toEqual({ sent: 10, distinct_commissions: 10 });
  expect(await payout(false)).toBeNull(); // guest can accrue, never withdraw
  const contract = (
    await db.execute<{ id: string }>(
      sql`select lm_submit_contract(${tg},${JSON.stringify(contractFields)}::jsonb) id`,
    )
  ).rows[0]!.id;
  await db.execute(
    sql`select lm_upload_scan(${tg},${contract}::uuid,'document-file','document')`,
  );
  await db.execute(
    sql`select lm_decide_contract(${contract}::uuid,'approve',null,9001)`,
  );
  // All ten live payment facts above are fresh. Move this isolated ledger clock
  // past the holding period to exercise reservation, rejection and transfer.
  expect((await profile()).available).toBe(0);
  await db.execute(sql`update lm_commissions_log set confirmed_payment_at=confirmed_payment_at-interval '31 days'
    where partner_id=(select id from partners_lm_temp where tg_user_id=${tg})`);
  await db.execute(sql`select lm_reconcile_commissions(20)`);
  const batches = await Promise.all([payout(false), payout(false)]);
  expect(batches.filter(Boolean)).toHaveLength(1);
  const batch = batches.find(Boolean)!;
  expect((await profile()).available).toBe(0);
  const paid = async (id: string) =>
    (
      await db.execute<{ ok: boolean }>(
        sql`select lm_mark_paid(${id}::uuid,9001) ok`,
      )
    ).rows[0]!.ok;
  const review = async (
    id: string,
    action: "approve" | "reject" | "bank_declined",
    reason: string | null = null,
    reviewer = 9002,
  ) =>
    (
      await db.execute<{ ok: boolean }>(
        sql`select lm_decide_payout(${id}::uuid,${action},${reason},${reviewer}::bigint) ok`,
      )
    ).rows[0]!.ok;
  expect(await paid(batch)).toBe(false); // request or reservation alone cannot attest a transfer
  expect(await review(batch, "reject", "Исправьте реквизиты")).toBe(true);
  expect(await review(batch, "reject", "повтор")).toBe(false);
  expect((await profile()).available).toBe(10000);
  expect(await paid(batch)).toBe(false);
  const declined = (await payout(false))!;
  expect(await review(declined, "bank_declined", "Нет перевода")).toBe(false);
  expect(await review(declined, "approve")).toBe(true);
  const approval = (
    await db.execute(
      sql`select reviewed_at::text as at, reviewed_by::text as actor from lm_payout_requests where request_id=${declined}::uuid`,
    )
  ).rows[0]!;

  expect(await review(declined, "bank_declined", "")).toBe(false);
  expect(
    await review(declined, "bank_declined", "Банк отклонил перевод", 9003),
  ).toBe(true);
  expect(await review(declined, "bank_declined", "Повтор")).toBe(false);
  const payoutAudit = (
    await db.execute(
      sql`select reviewed_at::text as at, reviewed_by::text as actor, bank_declined_by::text as bank_actor, bank_declined_at >= reviewed_at as chronological from lm_payout_requests where request_id=${declined}::uuid`,
    )
  ).rows[0];
  expect(payoutAudit).toEqual({
    ...approval,
    actor: "9002",
    bank_actor: "9003",
    chronological: true,
  });
  expect(await paid(declined)).toBe(false);
  expect((await profile()).available).toBe(10000);
  const retry = (await payout(false))!;
  expect(retry).not.toBe(batch);
  expect(await review(retry, "approve")).toBe(true);
  expect(await review(retry, "reject", "устарело")).toBe(false);
  expect(await review(retry, "approve")).toBe(false);
  expect((await profile()).balance).toBe(10000); // approval preserves money in the reserved batch
  expect((await profile()).available).toBe(0);
  expect(await payout(true)).toBeNull();
  expect(await paid(retry)).toBe(true);
  expect(await review(retry, "bank_declined", "Уже оплачен")).toBe(false);
  expect(await paid(retry)).toBe(false);
  expect((await profile()).balance).toBe(0);
  expect(await payout(false)).toBeNull();
  const rejectedFinal = (await payout(true))!;
  expect(await review(rejectedFinal, "reject", "Нужно уточнение")).toBe(true);
  expect((await profile()).status).toBe("CONTRACTED");
  const final = (await payout(true))!;
  expect(await review(final, "approve")).toBe(true);
  expect(await paid(final)).toBe(true);
  expect((await profile()).status).toBe("CLOSED");
  await db.execute(sql`select lm_consent(${tg},'promo')`);
  expect((await profile()).status).toBe("CLOSED");
  expect(
    (
      await db.execute(
        sql`select count(*)::int n from lm_events where tg_user_id=${tg} and kind='promo_threshold'`,
      )
    ).rows[0]?.n,
  ).toBe(1);
}, 120_000);
