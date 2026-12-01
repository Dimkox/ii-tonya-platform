import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { RuntimeConfig } from "@ii-tonya/config";
import {
  startExpertReferralTestDatabase,
  type ExpertReferralTestDatabase,
} from "../../../packages/db/src/testkit/expert-referral.js";
import * as notifications from "./lm-notifications.js";
import { createLmComposition } from "./lm-staff-composition.js";

let fixture: ExpertReferralTestDatabase;
beforeAll(async () => {
  fixture = await startExpertReferralTestDatabase();
}, 120000);
afterAll(async () => {
  await fixture?.stop();
}, 120000);

it("leases only promo events with the guest capability and never exposes a staff application", async () => {
  const send = vi.fn<typeof fetch>(async () =>
    Response.json({ ok: true, result: { message_id: 1 } }),
  );
  vi.stubGlobal("fetch", send);
  try {
    const config = {
      features: { expertApplicant: true },
      expertApplicant: {
        waitlistLmEnabled: true,
        botId: "22222",
        botToken: "22222:promo",
      },
    } as RuntimeConfig;
    const c = createLmComposition(fixture.db, config, {
      LM_STAFF_ENABLED: "false",
    });
    expect(c?.staff).toBeUndefined();
    await fixture.db
      .execute(sql`insert into lm_events(kind,tg_user_id,request_id,payload) values
      ('staff_contract',888,gen_random_uuid(),'{"full_name":"private staff application"}'),
      ('promo_accrued',777,gen_random_uuid(),'{"amount":1000}')`);
    await c!.drain();
    await c!.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "https://api.telegram.org/bot22222:promo/sendMessage",
      expect.objectContaining({
        body: expect.stringContaining('"chat_id":"777"'),
      }),
    );
    const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
    expect(body.text).toMatch(/1\s?000 ₽/u);
    const queued = await fixture.db.execute(
      sql`select kind from lm_events where delivered_at is null and claimed_at is null`,
    );
    expect(queued.rows).toEqual([{ kind: "staff_contract" }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("marks only the earliest ledger credit for the partner, even when both notices arrive after later credits", async () => {
  const deliver = vi
    .spyOn(notifications, "deliverLmEvent")
    .mockResolvedValue(undefined);
  try {
    await fixture.db.execute(sql`select lm_consent(779,'promo')`);
    for (const resident of [
      await fixture.createUser(),
      await fixture.createUser(),
    ]) {
      await fixture.db
        .execute(sql`insert into lm_commissions_log(partner_id,resident_user_id,wave_intent_id)
        select id,${resident}::uuid,gen_random_uuid() from partners_lm_temp where tg_user_id=779`);
    }
    const config = {
      features: { expertApplicant: true },
      expertApplicant: {
        waitlistLmEnabled: true,
        botId: "22222",
        botToken: "22222:promo",
      },
    } as RuntimeConfig;
    const c = createLmComposition(fixture.db, config, {});
    await c!.drain();
    const notices = deliver.mock.calls.filter(([e]) => e.tg_user_id === "779");
    expect(notices.map(([e]) => e.payload)).toEqual([
      { amount: 1000, first_payment: true, status: "ACTIVE_GUEST" },
      { amount: 1000, first_payment: false, status: "ACTIVE_GUEST" },
    ]);
    expect(notices[0]?.[1]).toHaveProperty("contractAvailable", false);
  } finally {
    deliver.mockRestore();
  }
});
