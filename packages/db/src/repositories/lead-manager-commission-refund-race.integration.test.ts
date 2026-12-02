import { afterAll, beforeAll, expect, it } from "vitest";
import {
  startExpertReferralTestDatabase,
  type ExpertReferralTestDatabase,
} from "../testkit/expert-referral.js";

let cluster: ExpertReferralTestDatabase;
beforeAll(async () => {
  cluster = await startExpertReferralTestDatabase();
}, 120000);
afterAll(async () => {
  await cluster?.stop();
}, 120000);

it.each(["request", "approve", "paid"] as const)(
  "serializes %s with a timely reversal being persisted",
  async (phase) => {
    const pool = cluster.db.$client;
    const tg = { request: 74001, approve: 74002, paid: 74003 }[phase];
    const fields = {
      full_name: "Тестовый партнёр",
      inn: "500100732259",
      region: "Москва",
      email: "test@example.org",
      phone: "+79001112233",
      tax_status: "SELF_EMPLOYED_NPD",
    };
    const details = { account: "12345678901234567890", bank: "Банк" };
    await pool.query("select lm_consent($1,'promo')", [tg]);
    const contract = (
      await pool.query("select lm_submit_contract($1,$2) id", [tg, fields])
    ).rows[0].id;
    await pool.query("select lm_upload_scan($1,$2,'test-file','document')", [
      tg,
      contract,
    ]);
    await pool.query("select lm_decide_contract($1,'approve',null,9002)", [
      contract,
    ]);
    const users = [];
    for (let i = 0; i < 10; i++) users.push(await cluster.createUser());
    await pool.query(
      `insert into lm_commissions_log(partner_id,resident_user_id,wave_intent_id,date_created)
    select p.id,resident,gen_random_uuid(),now()-interval '31 days'
    from partners_lm_temp p cross join unnest($2::uuid[]) resident where p.tg_user_id=$1`,
      [tg, users],
    );
    const request = "select lm_request_payout($1,$2,false) result";
    const approve = "select lm_decide_payout($1,'approve',null,9002) result";
    const id =
      phase === "request"
        ? null
        : (await pool.query(request, [tg, details])).rows[0].result;
    if (phase === "paid")
      expect((await pool.query(approve, [id])).rows[0].result).toBe(true);
    const refund = await pool.connect(),
      payout = await pool.connect();
    let finished = false;
    try {
      await refund.query("begin");
      const holder = (await refund.query("select pg_backend_pid() id")).rows[0]
        .id;
      const waiter = (await payout.query("select pg_backend_pid() id")).rows[0]
        .id;
      // The source-specific trigger persists this exact field after confirming the payment reversal.
      await refund.query(
        "update lm_commissions_log set refunded_at=date_created+interval '1 day' where resident_user_id=$1",
        [users[0]],
      );
      const operation = (
        phase === "request"
          ? payout.query(request, [tg, details])
          : payout.query(
              phase === "approve"
                ? approve
                : "select lm_mark_paid($1,9002) result",
              [id],
            )
      ).finally(() => {
        finished = true;
      });
      let blocked = false;
      try {
        const deadline = performance.now() + 5000;
        while (!finished && !blocked && performance.now() < deadline) {
          blocked = (
            await pool.query(
              "select $1::integer=any(pg_blocking_pids($2::integer)) blocked",
              [holder, waiter],
            )
          ).rows[0].blocked;
        }
      } finally {
        await refund.query("commit");
      }
      const outcome = (await operation).rows[0].result;
      expect.soft(blocked).toBe(true);
      expect(outcome).toBe(phase === "request" ? null : false);
      const requests = (
        await pool.query(
          "select r.status from lm_payout_requests r join partners_lm_temp p on p.id=r.partner_id where p.tg_user_id=$1",
          [tg],
        )
      ).rows;
      expect(requests.map((r) => r.status)).toEqual(
        phase === "request"
          ? []
          : [phase === "approve" ? "REQUESTED" : "APPROVED_BY_ADMIN"],
      );
      expect(
        (
          await pool.query(
            "select payment_status from lm_commissions_log where resident_user_id=$1",
            [users[0]],
          )
        ).rows[0].payment_status,
      ).toBe(phase === "request" ? "ACCRUED" : "IN_BATCH");
    } finally {
      await refund.query("rollback");
      refund.release();
      payout.release();
    }
  },
);
