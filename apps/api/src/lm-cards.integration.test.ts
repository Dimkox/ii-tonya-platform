import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import Fastify from "fastify";
import { sql } from "drizzle-orm";
import {
  startExpertReferralTestDatabase,
  type ExpertReferralTestDatabase,
} from "../../../packages/db/src/testkit/expert-referral.js";
import { createLmCards, normalizeLmCard } from "./lm-cards.js";
import { lmCardRoutes } from "./routes/lm-cards.js";

let cluster: ExpertReferralTestDatabase;
beforeAll(async () => {
  cluster = await startExpertReferralTestDatabase();
}, 120000);
afterAll(async () => {
  await cluster?.stop();
}, 120000);
const token = () =>
  Math.floor(100000 + Math.random() * 800000) +
  ":" +
  randomBytes(24).toString("hex");
function launch(token: string, id: number, extra: Record<string, string> = {}) {
  const params = new URLSearchParams({
    ...extra,
    user: JSON.stringify({ id }),
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
  });
  params.sort();
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  params.set(
    "hash",
    createHmac("sha256", key)
      .update([...params].map(([k, v]) => k + "=" + v).join("\n"))
      .digest("hex"),
  );
  return params.toString();
}
it("binds card admission, reservation, bank reveal and erasure to signed principals", async () => {
  const db = cluster.db,
    tg = 7601,
    manager = 7602,
    promo = token(),
    staff = token(),
    fields = {
      full_name: "Анна Иванова",
      inn: "500100732259",
      region: "Москва",
      email: "example@example.org",
      phone: "+79001112233",
      tax_status: "SELF_EMPLOYED_NPD",
    };
  const env = {
    LM_CARD_KEYS: JSON.stringify({ k1: randomBytes(32).toString("base64url") }),
    LM_CARD_KEY_ID: "k1",
  };
  const cards = createLmCards(
    db,
    env,
    promo,
    staff,
    new Set([String(manager)]),
    "promo",
  )!;
  const app = Fastify();
  await app.register(lmCardRoutes, { cards });
  const proof = launch(promo, tg),
    reviewer = launch(staff, manager);
  const ticket = (url: string) => new URL(url).searchParams.get("t")!;
  const launchTickets = new Map<string, string>();
  function formTicket(auth: string, body: Record<string, unknown>) {
    const key = JSON.stringify([
      auth,
      body.op === "reveal" ? body.request : body.final === true,
    ]);
    if (!launchTickets.has(key))
      launchTickets.set(
        key,
        ticket(
          body.op === "reveal"
            ? cards.staffLink(String(manager), String(body.request))
            : cards.partnerLink(String(tg), body.final === true),
        ),
      );
    return launchTickets.get(key)!;
  }
  const post = async (
    auth: string,
    body: Record<string, unknown>,
    origin = "https://ii-tonya.ru",
    signed = formTicket(auth, body),
  ) =>
    app.inject({
      method: "POST",
      url: "/v1/lm/cards",
      headers: { "x-lm-launch": auth, "x-lm-ticket": signed, origin },
      payload: body,
    });
  try {
    const page = await app.inject("/v1/lm/cards");
    expect(page.headers["cache-control"]).toContain("no-store");
    expect(page.headers["content-security-policy"]).toContain(
      "form-action 'none'",
    );
    expect((await post(proof, { op: "info" })).statusCode).toBe(403);
    await db.execute(sql`select lm_consent(${tg},'promo')`);
    const contract = (
      await db.execute<{ id: string }>(
        sql`select lm_submit_contract(${tg},${JSON.stringify(fields)}::jsonb) id`,
      )
    ).rows[0]!.id;
    await db.execute(
      sql`select lm_upload_scan(${tg},${contract}::uuid,'testing','document')`,
    );
    await db.execute(
      sql`select lm_decide_contract(${contract}::uuid,'approve',null,${manager}::bigint)`,
    );
    async function credit() {
      const resident = await cluster.createUser();
      await db.execute(
        sql`insert into lm_commissions_log(partner_id,resident_user_id,wave_intent_id,date_created) select id,${resident}::uuid,gen_random_uuid(),clock_timestamp()-interval '31 days' from partners_lm_temp where tg_user_id=${tg}`,
      );
    }
    for (let i = 0; i < 10; i++) await credit();
    const pan = "4" + "1".repeat(15),
      submit = { op: "submit", pan, bank: "Тестовый банк", final: true };
    expect(normalizeLmCard(pan)).toBe(pan);
    expect(
      (await post(proof, submit, "https://external.invalid")).statusCode,
    ).toBe(403);
    expect((await post(proof, { ...submit, cvv: "123" })).statusCode).toBe(403);
    const send = await post(proof, submit);
    expect(send.statusCode).toBe(200);
    const { request } = send.json();
    expect((await post(proof, submit)).json()).toEqual({ request });
    const reveal = { op: "reveal", request };
    expect((await post(reviewer, reveal)).statusCode).toBe(403);
    expect(
      (await post(launch(promo, tg, { chat_type: "group" }), { op: "info" }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await post(
          proof,
          { op: "info" },
          undefined,
          ticket(cards.partnerLink(String(manager), false)),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post(
          proof,
          submit,
          undefined,
          ticket(cards.partnerLink(String(tg), false)),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post(
          reviewer,
          reveal,
          undefined,
          ticket(cards.staffLink(String(manager), randomUUID())),
        )
      ).statusCode,
    ).toBe(403);
    const stored =
      await db.execute(sql`select r.recipient_details_snapshot,a.lm_card_envelope,
      (select jsonb_agg(payload) from lm_events where request_id=r.request_id) events from lm_payout_requests r
      join partners_lm_active a using(partner_id) where r.request_id=${request}::uuid`);
    expect(JSON.stringify(stored.rows)).not.toContain(pan);
    expect(stored.rows[0]?.recipient_details_snapshot).toMatchObject({
      bank: submit.bank,
      last4: pan.slice(-4),
    });
    await db.execute(
      sql`select lm_decide_payout(${request}::uuid,'approve',null,${manager}::bigint)`,
    );
    expect((await post(launch(promo, manager), reveal)).statusCode).toBe(403);
    expect((await post(launch(staff, tg), reveal)).statusCode).toBe(403);
    expect((await post(reviewer, reveal)).json()).toEqual({
      bank: submit.bank,
      pan,
    });
    const audit = await db.execute(
      sql`select card_reveal_count n,card_revealed_by::text actor from lm_payout_requests where request_id=${request}::uuid`,
    );
    expect(audit.rows[0]).toEqual({ n: 1, actor: String(manager) });
    await db.execute(
      sql`select lm_decide_payout(${request}::uuid,'bank_declined','Банк отклонил',${manager}::bigint)`,
    );
    expect((await post(reviewer, reveal)).statusCode).toBe(403);
    const rejected = (await post(launch(promo, tg), { op: "info" })).json();
    expect(rejected.ref).toBeNull();
    const wrongRef = (
      stored.rows[0]?.recipient_details_snapshot as { card_ref: string }
    ).card_ref;
    expect(
      (
        await post(launch(promo, tg), {
          op: "submit",
          ref: wrongRef,
          final: true,
        })
      ).statusCode,
    ).toBe(403);
    const paid = (
      await post(launch(promo, tg), { ...submit, final: false })
    ).json().request;
    await db.execute(
      sql`select lm_decide_payout(${paid}::uuid,'approve',null,${manager}::bigint)`,
    );
    await db.execute(
      sql`select lm_mark_paid(${paid}::uuid,${manager}::bigint)`,
    );
    await credit();
    const saved = (await post(launch(promo, tg), { op: "info" })).json();
    expect(saved).toMatchObject({ last4: pan.slice(-4), bank: submit.bank });
    const reuse = await post(launch(promo, tg), {
      op: "submit",
      ref: saved.ref,
      final: true,
    });
    expect(reuse.statusCode).toBe(200);
    const second = reuse.json().request;
    await db.execute(
      sql`select lm_decide_payout(${second}::uuid,'approve',null,${manager}::bigint)`,
    );
    await db.execute(
      sql`select lm_mark_paid(${second}::uuid,${manager}::bigint)`,
    );
    expect(
      (await post(reviewer, { op: "reveal", request: second })).statusCode,
    ).toBe(403);
    expect(
      (
        await db.execute(
          sql`select lm_card_envelope from partners_lm_active where tg_user_id=${tg}`,
        )
      ).rows[0]?.lm_card_envelope,
    ).toBeNull();
    await db.execute(sql`select lm_erase(${tg},'promo')`);
    expect(
      (
        await db.execute(
          sql`select recipient_details_snapshot from lm_payout_requests where request_id=${request}::uuid`,
        )
      ).rows[0]?.recipient_details_snapshot,
    ).toEqual({});
  } finally {
    await app.close();
  }
}, 120000);
