import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestPostgres, type TestDatabase } from "../testkit/postgres.js";

// This slice exercises the LM migrations against persisted payment evidence.
// Provider verification and the upstream writers have separate integration suites.
let fixture: TestDatabase;
beforeAll(async () => {
  fixture = await startTestPostgres();
  const pool = fixture.db.$client;
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE channel_identities(user_id uuid,provider text,status text,external_id text,external_chat_id text,bot_key text);
    CREATE TABLE expert_promo_registrations(user_id uuid,referrer_user_id uuid);
    CREATE TABLE expert_first_residency_settlements(id uuid PRIMARY KEY,settlement_invitee_user_id uuid,qualifying_order_id uuid,expert_id uuid,qualifying_payment_attempt_id uuid,settlement_expert_active boolean,settlement_expert_verified boolean,settlement_abuse_cleared boolean);
    CREATE TABLE expert_residency_orders(id uuid,expert_id uuid,provider_payment_id text,status text,currency text,cash_minor bigint,settled_at timestamptz,created_at timestamptz);
    CREATE TABLE expert_residency_payment_attempts(id uuid,order_id uuid,provider text,provider_request_id text,status text,currency text,expected_amount_minor bigint);
    CREATE TABLE expert_residency_provider_operations(order_id uuid,provider text,provider_object_id text,operation_kind text,environment_mode text,amount_minor bigint,currency text,status text);
    CREATE TABLE expert_residency_provider_event_inbox(order_id uuid,provider text,payment_id text,currency text,amount_minor bigint,authenticated boolean,verified_at timestamptz,event_kind text,status text,result_code text,identity_version int,occurred_at timestamptz,external_event_id uuid unique);
    CREATE TABLE early_bird_payment_successes(intent_id uuid,user_id uuid,provider_object_id text,captured_at timestamptz,disposition text);
    CREATE TABLE early_bird_composite_intents(id uuid,user_id uuid,provider_mode text,pricing_policy text,grant_id uuid,subscription_minor bigint,status text,created_at timestamptz,total_minor bigint);
    CREATE TABLE early_bird_verified_bindings(intent_id uuid,user_id uuid,provider_object_id text);
    CREATE TABLE early_bird_payment_full_refunds(intent_id uuid primary key,user_id uuid,amount_minor bigint,occurred_at timestamptz,provider_refund_id text,evidence_digest text);
    CREATE TABLE early_bird_refund_reconciliation(intent_id uuid,user_id uuid,amount_minor bigint,observed_at timestamptz,provider_refund_id text);
    CREATE TABLE early_bird_deferred_invoices(id uuid,account_id uuid,user_id uuid,provider_id text,amount_minor bigint,evidence_digest text,captured_at timestamptz,stage text);
    CREATE TABLE early_bird_deferred_accounts(id uuid,user_id uuid,policy_version text,grant_id uuid,created_at timestamptz,subscription_minor bigint);
    CREATE TABLE early_bird_deferred_verified_bindings(invoice_id uuid,user_id uuid,provider_id text,amount_minor bigint,evidence_digest text);
    CREATE TABLE early_bird_deferred_refund_facts(invoice_id uuid,user_id uuid,amount_minor bigint,observed_at timestamptz default clock_timestamp(),provider_refund_id text primary key,evidence_digest text);
    CREATE TABLE early_bird_deferred_verified_refund_bindings(invoice_id uuid,user_id uuid,provider_payment_id text,provider_refund_id text,amount_minor bigint,evidence_digest text);
    CREATE TABLE early_bird_deferred_refund_resolutions(provider_refund_id text);
    CREATE TABLE early_bird_refund_registry(provider_refund_id text,intent_id uuid,deferred_invoice_id uuid,user_id uuid,amount_minor bigint);
    CREATE TABLE early_bird_deferred_refund_reconciliation(provider_refund_id text,invoice_id uuid,user_id uuid,amount_minor bigint);
  `);
  const dir = new URL("../../migrations/", import.meta.url);
  for (const name of readdirSync(dir)
    .filter((n) => /^009[3-7]_.*\.sql$/u.test(n))
    .sort())
    await pool.query(readFileSync(new URL(name, dir), "utf8"));
}, 120000);
afterAll(async () => {
  await fixture?.stop();
}, 120000);

type Source = "residency" | "wave" | "deferred";
const day = 86400000;
async function payment(source: Source, buyer: string, paid: Date) {
  const pool = fixture.db.$client;
  const fact = randomUUID(),
    order = randomUUID(),
    attempt = randomUUID(),
    expert = randomUUID(),
    provider = "pay_" + randomUUID();
  if (source === "residency") {
    await pool.query(
      "insert into expert_first_residency_settlements values($1,$2,$3,$4,$5,true,true,true)",
      [fact, buyer, order, expert, attempt],
    );
    await pool.query(
      "insert into expert_residency_orders values($1,$2,$3,'settled','RUB',1000,$4::timestamptz+interval '2 days',$4)",
      [order, expert, provider, paid],
    );
    await pool.query(
      "insert into expert_residency_payment_attempts values($1,$2,'yookassa',$3,'settled','RUB',1000)",
      [attempt, order, provider],
    );
    await pool.query(
      "insert into expert_residency_provider_operations values($1,'yookassa',$2,'create_payment','live',1000,'RUB','succeeded')",
      [order, provider],
    );
    await pool.query(
      "insert into expert_residency_provider_event_inbox values($1,'yookassa',$2,'RUB',1000,true,$3,'settled','processed','settled',1,$3,$4)",
      [order, provider, paid, randomUUID()],
    );
  } else if (source === "wave") {
    await pool.query(
      "insert into early_bird_composite_intents values($1,$2,'live','wave1_standard_v1',null,600,'settled',$3,1000)",
      [fact, buyer, paid],
    );
    await pool.query(
      "insert into early_bird_verified_bindings values($1,$2,$3)",
      [fact, buyer, provider],
    );
    await pool.query(
      "insert into early_bird_payment_successes values($1,$2,$3,$4,'eligible')",
      [fact, buyer, provider, paid],
    );
  } else {
    await pool.query(
      "insert into early_bird_deferred_accounts values($1,$2,'wave1_standard_v1',null,$3,1000)",
      [order, buyer, paid],
    );
    await pool.query(
      "insert into early_bird_deferred_verified_bindings values($1,$2,$3,1000,'evidence')",
      [fact, buyer, provider],
    );
    await pool.query(
      "insert into early_bird_deferred_invoices values($1,$2,$3,$4,1000,'evidence',$5,'subscription')",
      [fact, order, buyer, provider, paid],
    );
  }
  return { fact, order, provider, buyer, source };
}
async function refund(
  p: Awaited<ReturnType<typeof payment>>,
  full: boolean,
  when: Date,
  id = randomUUID(),
  providerAt: Date | null = when,
) {
  const pool = fixture.db.$client;
  if (
    p.source !== "residency" &&
    (full || p.source === "deferred") &&
    providerAt
  ) {
    await pool.query("select lm_store_refund_time($1,$2,$3,$4)", [
      id,
      p.fact,
      p.source,
      providerAt,
    ]);
  }
  if (p.source === "residency") {
    await pool.query(
      "insert into expert_residency_provider_event_inbox values($1,'yookassa',$2,'RUB',500,true,$3,'refunded','processed',$4,1,$3,$5) on conflict do nothing",
      [p.order, p.provider, when, full ? "terminated" : "partial_refund", id],
    );
  } else if (p.source === "deferred") {
    await pool.query(
      "insert into early_bird_deferred_refund_facts(invoice_id,user_id,amount_minor,observed_at,provider_refund_id) values($1,$2,500,$3,$4) on conflict do nothing",
      [p.fact, p.buyer, when, id],
    );
  } else if (full) {
    await pool.query(
      "insert into early_bird_payment_full_refunds(intent_id,user_id,amount_minor,occurred_at,provider_refund_id) values($1,$2,1000,$3,$4) on conflict do nothing",
      [p.fact, p.buyer, when, id],
    );
  } else {
    await pool.query(
      "insert into early_bird_refund_reconciliation(intent_id,user_id,amount_minor,observed_at) values($1,$2,500,$3)",
      [p.fact, p.buyer, when],
    );
  }
}

it.each(["residency", "wave", "deferred"] as const)(
  "uses the original %s payment clock and exact refund source, counting a buyer once",
  async (source) => {
    const pool = fixture.db.$client;
    const paid = new Date("2025-01-01T00:00:00Z");
    const eligible = new Date(+paid + 30 * day);
    for (const [index, offset] of [-1, 0, 1].entries()) {
      const buyer = randomUUID(),
        tg = { residency: 1100, wave: 2100, deferred: 3100 }[source] + index;
      await pool.query("insert into users values($1)", [buyer]);
      const partner = (
        await pool.query("select lm_consent($1,'promo')->>'promo_code' code", [
          tg,
        ])
      ).rows[0].code;
      await pool.query("select lm_attribute($1,$2,'promo')", [
        tg + 10000,
        partner,
      ]);
      await pool.query(
        "update lm_attributions set resident_user_id=$1,clicked_at=$2::timestamptz-interval '2 days',registered_at=$2::timestamptz-interval '1 day' where tg_user_id=$3",
        [buyer, paid, tg + 10000],
      );
      const original = await payment(source, buyer, paid);
      await pool.query("select lm_reconcile_commissions(50)");
      const position = async () => {
        const rows = (
          await pool.query(
            "select transaction_id, eligible_at,refunded_at from lm_commission_positions where resident_user_id=$1",
            [buyer],
          )
        ).rows;
        expect(rows).toHaveLength(1);
        return rows[0]!;
      };
      const first = await position();
      expect(first).toMatchObject({ eligible_at: eligible, refunded_at: null });
      const later = await payment(source, buyer, new Date(+paid + day));
      await pool.query("select lm_reconcile_commissions(50)");
      await refund(later, false, new Date(+paid + 2 * day));
      await refund(later, true, new Date(+paid + 3 * day));
      const partial = new Date(+paid + 4 * day);
      await refund(original, false, partial);
      expect(await position()).toEqual(first);
      const when = new Date(+eligible + offset),
        event = randomUUID();
      await refund(original, true, when, event);
      await refund(original, true, when, event);
      await pool.query("select lm_reconcile_commissions(50)");
      expect(await position()).toEqual({
        ...first,
        refunded_at: offset < 0 ? when : null,
      });
      const profile = (await pool.query("select lm_profile($1) p", [tg]))
        .rows[0].p;
      expect(profile.balance).toBe(offset < 0 ? 0 : 1000);
    }
  },
);

it("keeps a Wave refund's provider clock distinct from an exact canonical replay", async () => {
  const { pool, paid, original, position } = await posted("wave", 4750);
  const seen = new Date(+paid + 32 * day);
  const actual = new Date(+paid + 29 * day);
  const other = new Date(+paid + 31 * day);
  const id = randomUUID();
  const digest = "sha256:" + createHash("sha256").update(id).digest("hex");
  await pool.query(
    "insert into early_bird_payment_full_refunds values($1,$2,1000,$3,$4,$5)",
    [original.fact, original.buyer, seen, id, digest],
  );
  const replay = (at: Date, evidence = digest) =>
    pool.query("select early_bird_record_full_refund($1,$2,$3,$4,1000,$5)", [
      original.fact,
      original.buyer,
      id,
      evidence,
      at,
    ]);
  const times = () =>
    pool.query(
      "select provider_created_at from lm_provider_refund_times where provider_refund_id=$1",
      [id],
    );

  // An old canonical row carries its local observation, not the provider clock.
  await replay(seen);
  await replay(other);
  await replay(actual);
  expect((await times()).rows).toEqual([]);
  expect(await position()).toEqual({
    refunded_at: null,
    timing_review_required: true,
  });

  // A post-0097 refund has immutable timing persisted on first recording.
  await pool.query("select lm_store_refund_time($1,$2,'wave',$3)", [
    id,
    original.fact,
    actual,
  ]);
  await replay(seen);
  await replay(actual);
  await expect(replay(other)).rejects.toThrow("lm_refund_time_conflict");
  const differentDigest =
    "sha256:" + createHash("sha256").update(randomUUID()).digest("hex");
  await expect(replay(seen, differentDigest)).rejects.toThrow(
    "early_bird_refund_conflict",
  );
  expect((await times()).rows).toEqual([{ provider_created_at: actual }]);
  expect(await position()).toEqual({
    refunded_at: actual,
    timing_review_required: false,
  });
});

async function posted(source: Source, tg: number) {
  const pool = fixture.db.$client,
    buyer = randomUUID(),
    paid = new Date("2025-01-01T10:00:00Z");
  await pool.query("insert into users values($1)", [buyer]);
  const {
    rows: [partner],
  } = await pool.query("select lm_consent($1,'promo')->>'promo_code' code", [
    tg,
  ]);
  await pool.query("select lm_attribute($1,$2,'promo')", [
    tg + 10000,
    partner.code,
  ]);
  await pool.query(
    "update lm_attributions set resident_user_id=$1,clicked_at=$2::timestamptz-interval '2 days',registered_at=$2::timestamptz-interval '1 day' where tg_user_id=$3",
    [buyer, paid, tg + 10000],
  );
  const original = await payment(source, buyer, paid);
  await pool.query("select lm_reconcile_commissions(50)");
  const position = async () =>
    (
      await pool.query(
        "select refunded_at,timing_review_required from lm_commission_positions where resident_user_id=$1",
        [buyer],
      )
    ).rows[0];
  return { pool, paid, original, position };
}

it("uses the last effective residency refund part even when the earlier one is processed last", async () => {
  const { paid, original, position } = await posted("residency", 4401);
  await refund(original, false, new Date(+paid + 31 * day));
  await refund(original, true, new Date(+paid + 29 * day));
  expect(await position()).toEqual({
    refunded_at: null,
    timing_review_required: false,
  });
});

it.each(["wave", "deferred"] as const)(
  "uses only independently bound evidence when replaying a historical %s refund",
  async (source) => {
    for (const [index, refundDay] of [29, 31].entries()) {
      const tg = (source === "wave" ? 4500 : 4600) + index;
      const { pool, paid, original, position } = await posted(source, tg);
      const seen = new Date(+paid + 32 * day),
        actual = new Date(+paid + refundDay * day),
        id = randomUUID();
      let replay: () => Promise<unknown>;
      if (source === "wave") {
        const digest =
          "sha256:" + createHash("sha256").update(id).digest("hex");
        await pool.query(
          "insert into early_bird_payment_full_refunds values($1,$2,1000,$3,$4,$5)",
          [original.fact, original.buyer, seen, id, digest],
        );
        replay = () =>
          pool.query(
            "select early_bird_record_full_refund($1,$2,$3,$4,1000,$5)",
            [original.fact, original.buyer, id, digest, actual],
          );
      } else {
        const fields = {
          invoiceId: original.fact,
          userId: original.buyer,
          providerPaymentId: original.provider,
          providerRefundId: id,
          refundAmountMinor: "1000",
          providerCreatedAt: actual.toISOString(),
        };
        const bytes = JSON.stringify(fields),
          digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        await pool.query(
          "insert into early_bird_deferred_verified_refund_bindings values($1,$2,$3,$4,1000,$5)",
          [original.fact, original.buyer, original.provider, id, digest],
        );
        const commit = (evidence: string) =>
          pool.query(
            "select early_bird_deferred_commit_refund($1,$2,$3,$4,1000,$5)",
            [original.fact, original.buyer, original.provider, id, evidence],
          );
        // The old supported caller persisted a verified digest without the provider timestamp.
        await commit(digest);
        await expect(
          commit(
            JSON.stringify({
              ...fields,
              providerCreatedAt: new Date(+actual - day).toISOString(),
            }),
          ),
        ).rejects.toThrow("early_bird_deferred_refund_binding");
        replay = () => commit(bytes);
      }
      expect(await position()).toEqual({
        refunded_at: null,
        timing_review_required: true,
      });
      const profile = async () =>
        (await pool.query("select lm_profile($1) p", [tg])).rows[0].p;
      expect(await profile()).toMatchObject({
        available: 0,
        balance: 1000,
        under_review: 1000,
      });
      await replay();
      await replay();
      const historicalWave = source === "wave";
      expect(await position()).toEqual({
        refunded_at: !historicalWave && refundDay < 30 ? actual : null,
        timing_review_required: historicalWave,
      });
      expect(await profile()).toMatchObject({
        available: historicalWave || refundDay < 30 ? 0 : 1000,
        under_review: historicalWave ? 1000 : 0,
      });
    }
  },
);
