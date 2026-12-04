import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../packages/db/src/testkit/postgres.js";
import { seedClientConsent } from "../../packages/db/src/testkit/client-consent.js";
import { listFocusGroupConsultations } from "../../apps/api/src/focus-group-contacts.js";
import { focusGroupCheckoutForBot } from "../../apps/api/src/focus-group-checkout.js";

let fixture: TestDatabase;
beforeAll(async () => {
  fixture = await startTestPostgres();
  await fixture.migrate();
}, 120000);
afterAll(async () => {
  await fixture?.stop();
}, 60000);
const scope = {
  botKey: "fg.access." + randomUUID(),
  messagingConsentPolicyVersion: "client-messaging-v1",
};

it("keeps revoked and missing identities out before paginating the manager's private recovery list", async () => {
  const visible: string[] = [];
  for (let i = 1; i <= 16; i++) {
    const user = await fixture.createUser(),
      chat = String(700000 + i);
    const id = "00000000-0000-4000-8000-" + i.toString().padStart(12, "0");
    await fixture.db.execute(
      sql`insert into focus_group_members(id,bot_key,telegram_user_id,source_type) values (${id}::uuid,${scope.botKey},${chat}::bigint,'SELF_SERVICE')`,
    );
    await fixture.db.execute(
      sql`insert into focus_group_consultations(member_id,kind) values (${id}::uuid,'fg_interest_self_service')`,
    );
    if (i <= 13 && i % 2 === 0) continue;
    await fixture.db.execute(
      sql`insert into channel_identities(user_id,provider,bot_key,external_id,external_chat_id,status) values(${user}::uuid,'telegram',${scope.botKey},${chat},${chat},'active')`,
    );
    const grant = await seedClientConsent(fixture.db, user, "client_messaging");
    if (i <= 13) {
      await fixture.db.execute(
        sql`insert into consents(user_id,consent_type,decision,policy_version,created_at) select user_id,consent_type,'denied',policy_version,created_at from consents where id=${grant.decisionId}::uuid`,
      );
    } else visible.push(chat);
  }
  const listing = await listFocusGroupConsultations(
    fixture.db,
    scope.botKey,
    null,
    scope.messagingConsentPolicyVersion,
  );
  expect(listing.split("\n").map((line) => line.split("User ID: ")[1])).toEqual(
    visible,
  );
});

it("refuses a forged organic payment before creating a reservation", async () => {
  const chat = "700099";
  await fixture.db.execute(
    sql`insert into focus_group_members(bot_key,telegram_user_id,source_type) values (${scope.botKey},${chat}::bigint,'SELF_SERVICE')`,
  );
  const createPayment = vi.fn();
  const checkout = focusGroupCheckoutForBot(fixture.db, scope.botKey, {
    client: { createPayment },
  } as never)({ telegramUserId: chat } as never);
  expect((await checkout("full", 1, "expert@example.org")).text).toContain(
    "Хочу в Фокус-группу",
  );
  expect(
    (
      await fixture.db.execute(
        sql`select p.id from focus_group_payment_intents p join focus_group_members m on m.id=p.member_id where m.bot_key=${scope.botKey} and m.telegram_user_id=${chat}::bigint`,
      )
    ).rows,
  ).toHaveLength(0);
  expect(createPayment).not.toHaveBeenCalled();
});
