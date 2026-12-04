import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { lockClientConsentSubject } from "../../packages/db/src/repositories/client-consent-authority.js";
import { seedClientConsent } from "../../packages/db/src/testkit/client-consent.js";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../packages/db/src/testkit/postgres.js";
import {
  startPublicExpertFuturePostgres,
  type PublicExpertFuturePostgres,
} from "../support/public-expert-gateway-provider.mjs";
import {
  declineFocusGroupOffer,
  drainFocusGroupContacts,
  enterFocusGroupOffer,
  focusGroupPartnerName,
  requestFocusGroupContact,
} from "../../apps/api/src/focus-group-contacts.js";

let db: TestDatabase;
let clock: PublicExpertFuturePostgres;
beforeAll(async () => {
  clock = await startPublicExpertFuturePostgres({
    advanceable: false,
    startsAt: "2026-12-10T12:00:00Z",
  });
  const previous = process.env.II_TONYA_TEST_POSTGRES_ADMIN_URL;
  process.env.II_TONYA_TEST_POSTGRES_ADMIN_URL = clock.connectionString;
  try {
    db = await startTestPostgres();
    await db.migrate();
  } finally {
    if (previous === undefined)
      delete process.env.II_TONYA_TEST_POSTGRES_ADMIN_URL;
    else process.env.II_TONYA_TEST_POSTGRES_ADMIN_URL = previous;
  }
}, 150000);
afterAll(async () => {
  try {
    await db?.stop();
  } finally {
    await clock?.stop();
  }
}, 60000);
afterEach(() => vi.unstubAllGlobals());

const newScope = () => ({
  botKey: "fg." + randomUUID(),
  messagingConsentPolicyVersion: "client-messaging-v1",
});
type Scope = ReturnType<typeof newScope>;
let chatNumber = 8000000;
async function resident(scope: Scope, consented = true) {
  const user = await db.createUser(),
    chat = String(++chatNumber);
  await db.db.execute(
    sql`insert into channel_identities(user_id,provider,external_id,bot_key,external_chat_id,status) values(${user}::uuid,'telegram',${chat},${scope.botKey},${chat},'active')`,
  );
  if (consented) await seedClientConsent(db.db, user, "client_messaging");
  await db.db.execute(
    sql`insert into expert_promo_funnel_state(user_id,status) values(${user}::uuid,'WAITING_FOR_LAUNCH')`,
  );
  await db.db.execute(
    sql`insert into expert_promo_guide_work(user_id,status,delivered_at,delivery_receipt) values(${user}::uuid,'delivered',clock_timestamp()-interval '25 hours',${randomUUID()})`,
  );
  return { user, chat };
}
function transport() {
  const received: Array<{ chat_id: string; text: string }> = [];
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    const payload = JSON.parse(String(options.body));
    received.push(payload);
    return Response.json({
      ok: true,
      result: {
        message_id: received.length,
        chat: { type: "private", id: Number(payload.chat_id) },
      },
    });
  });
  return received;
}
const drain = (scope: Scope) =>
  drainFocusGroupContacts(db.db, scope, randomUUID(), randomUUID(), "500001");

it("uses the PDF receipt and scoped private identity at the exact 24-hour and campaign boundaries", async () => {
  const scope = newScope();
  const { user } = await resident(scope);
  const check = async (at: string) =>
    (
      await db.db.execute(
        sql`select 1 from fg_organic_offer_recipients(${scope.botKey},${at}::timestamptz) where user_id=${user}::uuid`,
      )
    ).rows.length;
  await db.db.execute(
    sql`update expert_promo_guide_work set delivered_at='2026-12-24 19:00:00Z' where user_id=${user}::uuid`,
  );
  expect(await check("2026-12-25 18:59:59.999Z")).toBe(0);
  expect(await check("2026-12-25 19:00:00Z")).toBe(1);
  expect(await check("2026-12-25 20:59:59.999Z")).toBe(1);
  expect(await check("2026-12-25 21:00:00Z")).toBe(0);
  await db.db.execute(
    sql`update expert_promo_funnel_state set opt_out_ref=true,opt_out_at=now() where user_id=${user}::uuid`,
  );
  expect(await check("2026-12-25 19:00:00Z")).toBe(0);
});

it("sends one timed offer and a separate pre-purchase staff lead, including a concurrent repeat click", async () => {
  const scope = newScope(),
    { user, chat } = await resident(scope);
  const sends = transport();
  expect(
    await requestFocusGroupContact(
      db.db,
      scope,
      chat,
      "fg_interest_self_service",
    ),
  ).toBe(false);
  await Promise.all([drain(scope), drain(scope)]);
  expect(sends.map((m) => m.chat_id)).toEqual([chat]);
  expect(
    await requestFocusGroupContact(
      db.db,
      scope,
      chat,
      "fg_interest_self_service",
    ),
  ).toBe(true);
  let dispatch: Promise<void> | undefined;
  try {
    await db.db.transaction(async (tx) => {
      await lockClientConsentSubject(tx, user);
      const blocker = (
        await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      ).rows[0]!.pid;
      dispatch = drain(scope);
      let waiting = false;
      const until = Date.now() + 5000;
      while (!waiting && Date.now() < until) {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        waiting =
          (
            await tx.execute(
              sql`select 1 from pg_stat_activity x where x.datname=current_database() and ${blocker}::integer=any(pg_blocking_pids(x.pid)) and x.query like '%pg_advisory_xact_lock%'`,
            )
          ).rows.length > 0;
        if (!waiting) await delay(15);
      }
      expect(waiting).toBe(true);
      // A dispatcher taking the member before consent would already hold this row.
      await tx.execute(
        sql`select id from focus_group_members where bot_key=${scope.botKey} and telegram_user_id=${chat}::bigint for update nowait`,
      );
    });
  } finally {
    await dispatch;
  }
  expect(
    await requestFocusGroupContact(
      db.db,
      scope,
      chat,
      "fg_interest_self_service",
    ),
  ).toBe(true);
  await drain(scope);
  expect(sends.map((m) => m.chat_id)).toEqual([chat, "500001"]);
  expect(sends[1]?.text).toContain("Новый лид FG (Self-service)");
  expect(
    (
      await db.db.execute(
        sql`select l.kind from focus_group_consultations l join focus_group_members m on m.id=l.member_id where m.bot_key=${scope.botKey} and l.delivered_at is not null and not exists(select 1 from focus_group_payment_intents p where p.member_id=m.id)`,
      )
    ).rows,
  ).toEqual([{ kind: "fg_interest_self_service" }]);
}, 20000);

it("preserves the credited partner and sends no organic offer, then honors an organic decline and missing consent", async () => {
  const scope = newScope();
  const { chat } = await resident(scope);
  const code = (
    await db.db.execute<{ code: string }>(
      sql`select fg_register_sales_manager(${scope.botKey},900001) as code`,
    )
  ).rows[0]!.code;
  expect(await enterFocusGroupOffer(db.db, scope, chat, code)).toBe("MANAGER");
  const sends = transport();
  await drain(scope);
  expect(sends).toHaveLength(0);
  expect(await focusGroupPartnerName(db.db, scope, chat)).toBeNull();
  expect(
    await requestFocusGroupContact(
      db.db,
      scope,
      chat,
      "fg_interest_self_service",
    ),
  ).toBe(false);
  expect(
    await requestFocusGroupContact(db.db, scope, chat, "fg_question_manager"),
  ).toBe(true);
  await drain(scope);
  expect(sends.map((m) => m.chat_id)).toEqual(["500001"]);
  expect(
    (
      await db.db.execute(
        sql`select source_code from focus_group_members where bot_key=${scope.botKey} and telegram_user_id=${chat}::bigint`,
      )
    ).rows,
  ).toEqual([{ source_code: code }]);
  const next = newScope();
  const anon = await resident(next);
  await drain(next);
  expect(await declineFocusGroupOffer(db.db, next, anon.chat)).toBe(true);
  expect(
    await requestFocusGroupContact(
      db.db,
      next,
      anon.chat,
      "fg_interest_self_service",
    ),
  ).toBe(false);
  const no = newScope();
  await resident(no, false);
  await drain(no);
  await drain(next);
  expect(sends.map((m) => m.chat_id)).toEqual(["500001", anon.chat]);
});

it("withdrawal blocks a partner callback and a lost offer receipt is never duplicated", async () => {
  const scope = newScope();
  const { user, chat } = await resident(scope);
  const code = (
    await db.db.execute<{ code: string }>(
      sql`select fg_register_sales_manager(${scope.botKey},900003) as code`,
    )
  ).rows[0]!.code;
  expect(await enterFocusGroupOffer(db.db, scope, chat, code)).toBe("MANAGER");
  await db.db.execute(
    sql`update expert_promo_funnel_state set opt_out_ref=true,opt_out_at=now() where user_id=${user}::uuid`,
  );
  expect(
    await requestFocusGroupContact(db.db, scope, chat, "fg_question_manager"),
  ).toBe(false);
  const other = newScope();
  await resident(other);
  const sends = vi.fn(async () => {
    throw new Error("connection closed after request");
  });
  vi.stubGlobal("fetch", sends);
  await drain(other);
  await drain(other);
  expect(sends).toHaveBeenCalledTimes(1);
});
