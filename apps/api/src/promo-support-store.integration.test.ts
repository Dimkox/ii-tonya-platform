import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { seedClientConsent } from "../../../packages/db/src/testkit/client-consent.js";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../../packages/db/src/testkit/postgres.js";
import { createPromoSupportStore } from "./promo-support-store.js";

let db: TestDatabase;
const policy = "client-messaging-v1";
beforeAll(async () => {
  db = await startTestPostgres();
  await db.migrate();
}, 120000);
afterAll(async () => {
  await db?.stop();
});

async function fixture(grant = true) {
  const bot = randomUUID(),
    chat = "173",
    user = await db.createUser();
  await db.db
    .execute(sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id,status)
    values(${user}::uuid,'telegram',${bot},${chat},${chat},'active')`);
  if (grant) await seedClientConsent(db.db, user, "client_messaging");
  return {
    bot,
    chat,
    user,
    store: createPromoSupportStore(db.db, bot, policy),
    input: {
      telegramUserId: chat,
      updateId: 17,
      question: "Помогите с заявкой",
    },
  };
}

it("opens once on duplicate updates, isolates the bot and delivers one reply to the original private identity", async () => {
  const { bot, chat, store, input } = await fixture();
  const results = await Promise.all([store.open(input), store.open(input)]);
  expect(results.map((x) => x?.created).sort()).toEqual([false, true]);
  const id = results[0]!.id;
  expect(results[1]?.id).toBe(id);
  expect(await store.open({ ...input, question: "Changed" })).toBeNull();
  expect((await store.listOpen()).tickets).toEqual([
    { id, question: input.question },
  ]);
  const other = createPromoSupportStore(db.db, bot + "x", policy);
  expect(await other.readOpen(id)).toBeNull();
  expect(await other.reply(id, async () => "sent")).toBe("unavailable");
  const send = vi.fn(async (recipient: string) => {
    expect(recipient).toBe(chat);
    return "sent" as const;
  });
  const deliveries = await Promise.all([
    store.reply(id, send),
    store.reply(id, send),
  ]);
  expect(deliveries.sort()).toEqual(["sent", "unavailable"]);
  expect(send.mock.calls).toEqual([[chat]]);
  expect(await store.readOpen(id)).toBeNull();
  expect(await store.open(input)).toEqual({ id, created: false });
});

it("blocks missing consent or a changed identity and bounds manager pagination", async () => {
  const { bot, user, store, input } = await fixture(false);
  expect(await store.open(input)).toBeNull();
  await seedClientConsent(db.db, user, "client_messaging");
  for (let i = 0; i < 11; i++) await store.open({ ...input, updateId: i });
  const page = await store.listOpen();
  expect(page.tickets).toHaveLength(10);
  const last = await store.listOpen(page.next);
  expect(last.tickets).toHaveLength(1);
  expect(last.next).toBeNull();
  expect(
    new Set([...page.tickets, ...last.tickets].map((t) => t.id)).size,
  ).toBe(11);
  const id = last.tickets[0]!.id;
  await db.db.execute(
    sql`update channel_identities set external_chat_id='174' where user_id=${user}::uuid and bot_key=${bot}`,
  );
  expect(await store.readOpen(id)).toBeNull();
  expect(await store.reply(id, async () => "sent")).toBe("unavailable");
});

it("permits a definite rejection to be retried but holds every uncertain send for reconciliation", async () => {
  const { store, input } = await fixture();
  const id = (await store.open(input))!.id;
  expect(await store.reply(id, async () => "definitely_not_sent")).toBe(
    "definitely_not_sent",
  );
  expect(await store.readOpen(id)).toEqual({ id, question: input.question });
  expect(
    await store.reply(id, async () => {
      throw new Error("transport timeout");
    }),
  ).toBe("unknown");
  const send = vi.fn(async () => "sent" as const);
  expect(await store.reply(id, send)).toBe("unavailable");
  expect(send).not.toHaveBeenCalled();
});

it("recovers pending notifications after restart, sends only an opaque ID, and retains a fenced unknown outcome", async () => {
  const { bot, store, input } = await fixture();
  const id = (await store.open(input))!.id;
  const resumed = createPromoSupportStore(db.db, bot, policy);
  const send = vi.fn(async (ticket: string) => {
    expect(ticket).toBe(id);
    return "sent" as const;
  });
  const parallel = await Promise.all([
    resumed.notifyNext(send),
    store.notifyNext(send),
  ]);
  expect(parallel.sort()).toEqual(["empty", "sent"]);
  expect(send.mock.calls).toEqual([[id]]);
  const uncertain = (await store.open({ ...input, updateId: 21 }))!.id;
  expect(await resumed.notifyNext(async () => "unknown")).toBe("unknown");
  expect(await store.notifyNext(send)).toBe("empty");
  expect(await store.readOpen(uncertain)).toEqual({
    id: uncertain,
    question: input.question,
  });
  const abandoned = (await store.open({ ...input, updateId: 22 }))!.id;
  await db.db.execute(
    sql`update webhook_inbox set lease_until=null where provider=${"promo-support-notice:" + bot} and external_event_id=${abandoned}`,
  );
  expect(await resumed.notifyNext(send)).toBe("empty");
  expect(await resumed.readOpen(abandoned)).not.toBeNull();
});

it("honors the provider's 429 delay and ignores regranted recipients", async () => {
  const { bot, user, store, input } = await fixture();
  const id = (await store.open(input))!.id;
  const throttle = { retryAfterSeconds: 300 };
  expect(await store.notifyNext(async () => throttle)).toEqual(throttle);
  const send = vi.fn(async () => "sent" as const);
  expect(await store.notifyNext(send)).toBe("empty");
  const cooldown = await db.db.execute<{ valid: boolean }>(sql`select
    abs(extract(epoch from (lease_until-updated_at)) - 300) < 1 as valid
    from webhook_inbox where provider=${"promo-support-notice:" + bot} and external_event_id=${id}`);
  expect(cooldown.rows).toEqual([{ valid: true }]);
  await db.db.execute(
    sql`update webhook_inbox set lease_until=clock_timestamp() where provider=${"promo-support-notice:" + bot} and external_event_id=${id}`,
  );
  expect(await store.notifyNext(send)).toBe("sent");
  expect(send).toHaveBeenCalledTimes(1);
  const next = (await store.open({ ...input, updateId: 18 }))!.id;
  await seedClientConsent(db.db, user, "client_messaging");
  expect(await store.readOpen(next)).toBeNull();
  expect(await store.notifyNext(send)).toBe("empty");
  expect(await store.reply(next, send)).toBe("unavailable");
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps a permanent notice rejection out of the automatic queue and fences manual replies until retry_after", async () => {
  const { bot, store, input } = await fixture();
  const id = (await store.open(input))!.id;
  expect(await store.notifyNext(async () => "definitely_not_sent")).toBe(
    "definitely_not_sent",
  );
  const failed = await db.db.execute<{
    terminal: boolean;
  }>(sql`select (status='failed' and lease_until is null) as terminal
    from webhook_inbox where provider=${"promo-support-notice:" + bot} and external_event_id=${id}`);
  expect(failed.rows).toEqual([{ terminal: true }]);
  const send = vi.fn(async () => "sent" as const);
  expect(await store.notifyNext(send)).toBe("empty");
  expect(await store.readOpen(id)).not.toBeNull();
  const throttle = { retryAfterSeconds: 300 };
  expect(await store.reply(id, async () => throttle)).toEqual(throttle);
  expect(await store.reply(id, send)).toBe("unavailable");
  expect(send).not.toHaveBeenCalled();
  const cooldown = await db.db.execute<{
    valid: boolean;
  }>(sql`select abs(extract(epoch from (lease_until-updated_at)) - 300) < 1 as valid
    from webhook_inbox where provider=${"promo-support-reply:" + bot} and external_event_id=${id}`);
  expect(cooldown.rows).toEqual([{ valid: true }]);
  await db.db.execute(
    sql`update webhook_inbox set lease_until=clock_timestamp() where provider=${"promo-support-reply:" + bot} and external_event_id=${id}`,
  );
  expect(await store.reply(id, send)).toBe("sent");
  expect(send).toHaveBeenCalledTimes(1);
});
