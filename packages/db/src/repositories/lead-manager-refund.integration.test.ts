import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, expect, it } from "vitest";
import { startTestPostgres, type TestDatabase } from "../testkit/postgres.js";

let fixture: TestDatabase;
// Exercise the full LM migration against the exact upstream columns it consumes.
// Provider events below are synthetic previously persisted evidence, emitted in
// different orders; this suite does not call either provider or a real webhook.
beforeAll(async () => {
  fixture = await startTestPostgres();
  const pool = fixture.db.$client;
  await pool.query(`
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE channel_identities(user_id uuid,provider text,status text,external_id text,external_chat_id text,bot_key text);
    CREATE TABLE expert_promo_registrations(user_id uuid,referrer_user_id uuid);
    CREATE TABLE expert_first_residency_settlements(id uuid PRIMARY KEY,settlement_invitee_user_id uuid,qualifying_order_id uuid,expert_id uuid,qualifying_payment_attempt_id uuid,settlement_expert_active boolean,settlement_expert_verified boolean,settlement_abuse_cleared boolean);
    CREATE TABLE expert_residency_orders(id uuid,expert_id uuid,provider_payment_id text,status text,currency text,cash_minor bigint,settled_at timestamptz,created_at timestamptz);
    CREATE TABLE expert_residency_payment_attempts(id uuid,order_id uuid,provider text,provider_request_id text,status text,currency text,expected_amount_minor bigint);
    CREATE TABLE expert_residency_provider_operations(order_id uuid,provider text,provider_object_id text,operation_kind text,environment_mode text,amount_minor bigint,currency text,status text);
    CREATE TABLE expert_residency_provider_event_inbox(order_id uuid,provider text,payment_id text,currency text,amount_minor bigint,authenticated boolean,verified_at timestamptz,event_kind text,status text,result_code text);
    CREATE TABLE early_bird_payment_successes(intent_id uuid,user_id uuid,provider_object_id text,captured_at timestamptz,disposition text);
    CREATE TABLE early_bird_composite_intents(id uuid,user_id uuid,provider_mode text,pricing_policy text,grant_id uuid,subscription_minor bigint,status text,created_at timestamptz);
    CREATE TABLE early_bird_verified_bindings(intent_id uuid,user_id uuid,provider_object_id text);
    CREATE TABLE early_bird_payment_full_refunds(intent_id uuid);
    CREATE TABLE early_bird_deferred_invoices(id uuid,account_id uuid,user_id uuid,provider_id text,amount_minor bigint,evidence_digest text,captured_at timestamptz,stage text);
    CREATE TABLE early_bird_deferred_accounts(id uuid,user_id uuid,policy_version text,grant_id uuid,created_at timestamptz,subscription_minor bigint);
    CREATE TABLE early_bird_deferred_verified_bindings(invoice_id uuid,user_id uuid,provider_id text,amount_minor bigint,evidence_digest text);
    CREATE TABLE early_bird_deferred_refund_facts(invoice_id uuid);
  `);
  await pool.query(
    readFileSync(
      new URL("../../migrations/0093_lead_manager.sql", import.meta.url),
      "utf8",
    ),
  );
}, 120000);
afterAll(async () => {
  await fixture?.stop();
}, 120000);

it.each(["residency", "wave", "deferred"] as const)(
  "keeps %s commission independent of full-refund timing and still requires original verified payment",
  async (source) => {
    const db = fixture.db.$client;
    const tg = { residency: 160000, wave: 170000, deferred: 180000 }[source];
    const code = (
      await db.query("select lm_consent($1,'promo')->>'promo_code' code", [tg])
    ).rows[0].code;
    for (const [offset, timing] of [
      "posted",
      "unposted",
      "unverified",
    ].entries()) {
      const buyer = randomUUID(),
        fact = randomUUID(),
        expert = randomUUID(),
        order = randomUUID(),
        attempt = randomUUID(),
        provider = "pay_" + randomUUID();
      await db.query("insert into users(id) values($1)", [buyer]);
      const peer = tg + offset + 1;
      await db.query("select lm_attribute($1,$2,'promo')", [peer, code]);
      await db.query(
        "insert into channel_identities values($1,'telegram','active',$2,$2,'promo')",
        [buyer, String(peer)],
      );
      await db.query("insert into expert_promo_registrations values($1,null)", [
        buyer,
      ]);
      if (source === "residency") {
        await db.query(
          "insert into expert_first_residency_settlements values($1,$2,$3,$4,$5,true,true,true)",
          [fact, buyer, order, expert, attempt],
        );
        await db.query(
          "insert into expert_residency_orders values($1,$2,$3,'settled','RUB',1000000,clock_timestamp(),clock_timestamp())",
          [order, expert, provider],
        );
        await db.query(
          "insert into expert_residency_payment_attempts values($1,$2,'yookassa',$3,'settled','RUB',1000000)",
          [attempt, order, provider],
        );
        await db.query(
          "insert into expert_residency_provider_operations values($1,'yookassa',$2,'create_payment','live',1000000,'RUB','succeeded')",
          [order, provider],
        );
        if (timing !== "unverified")
          await db.query(
            "insert into expert_residency_provider_event_inbox values($1,'yookassa',$2,'RUB',1000000,true,now(),'settled','processed','settled')",
            [order, provider],
          );
      } else if (source === "wave") {
        await db.query(
          "insert into early_bird_composite_intents values($1,$2,'live','wave1_standard_v1',null,1000000,'settled',clock_timestamp())",
          [fact, buyer],
        );
        await db.query(
          "insert into early_bird_payment_successes values($1,$2,$3,clock_timestamp(),'eligible')",
          [fact, buyer, provider],
        );
        if (timing !== "unverified")
          await db.query(
            "insert into early_bird_verified_bindings values($1,$2,$3)",
            [fact, buyer, provider],
          );
      } else {
        await db.query(
          "insert into early_bird_deferred_accounts values($1,$2,'wave1_standard_v1',null,clock_timestamp(),1000000)",
          [order, buyer],
        );
        await db.query(
          "insert into early_bird_deferred_invoices values($1,$2,$3,$4,1000000,'evidence',clock_timestamp(),'subscription')",
          [fact, order, buyer, provider],
        );
        if (timing !== "unverified")
          await db.query(
            "insert into early_bird_deferred_verified_bindings values($1,$2,$3,1000000,'evidence')",
            [fact, buyer, provider],
          );
      }
      const reconcile = async () =>
        (await db.query("select lm_reconcile_commissions(50) count")).rows[0]
          .count;
      if (timing === "posted") expect(await reconcile()).toBe(1);
      if (source === "residency") {
        await db.query(
          "update expert_residency_orders set status='refunded' where id=$1",
          [order],
        );
        await db.query(
          "update expert_residency_payment_attempts set status='refunded' where id=$1",
          [attempt],
        );
      } else if (source === "wave") {
        await db.query(
          "insert into early_bird_payment_full_refunds values($1)",
          [fact],
        );
        await db.query(
          "update early_bird_composite_intents set status='refunded' where id=$1",
          [fact],
        );
      } else
        await db.query(
          "insert into early_bird_deferred_refund_facts values($1)",
          [fact],
        );
      expect(await reconcile()).toBe(timing === "unposted" ? 1 : 0);
      expect(await reconcile()).toBe(0);
    }
    expect(
      (await db.query("select lm_profile($1) profile", [tg])).rows[0].profile
        .balance,
    ).toBe(2000);
  },
);
