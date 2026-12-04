import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../../packages/db/src/testkit/postgres.js";
import { focusGroupCheckoutForBot } from "./focus-group-checkout.js";

let db: TestDatabase;
const scope = "refund-quota";
beforeAll(async () => {
  db = await startTestPostgres();
  await db.migrate();
  await db.db.execute(
    sql`create or replace function fg_first_enrollment_deadline() returns timestamptz language sql stable as $$select now()+interval '60 days'$$`,
  );
  await db.db.execute(
    sql`create or replace function fg_second_deadline(first_capture timestamptz) returns timestamptz language sql immutable as $$select first_capture+interval '504 hours'$$`,
  );
  await db.db.execute(sql`select fg_set_quota(${scope},'practice',10,99)`);
  await db.db.execute(
    sql`insert into focus_group_members(bot_key,telegram_user_id,source_type) select ${scope},i,'SELF_SERVICE' from generate_series(1,13)i`,
  );
  await db.db.execute(
    sql`with mgr as (insert into focus_group_sales_managers(bot_key,telegram_user_id) values(${scope},90) returning id,promo_code)
      update focus_group_members set source_type='MANAGER',sales_manager_id=mgr.id,source_code=mgr.promo_code
      from mgr where bot_key=${scope} and telegram_user_id=13`,
  );
  for (let id = 1; id <= 13; id++)
    await db.db.execute(
      sql`select fg_assign_quota(${scope},${id},'practice',99)`,
    );
});
afterAll(async () => {
  await db?.stop();
});

it("rolls back a tentative place and intent when the private payer identity is missing", async () => {
  const checkout = focusGroupCheckoutForBot(db.db, scope, {} as never);
  const reply = await checkout({ telegramUserId: "13" } as never)("full", 1);
  expect(reply.text).toContain("зарегистрируйтесь");
  expect(
    (
      await db.db.execute(
        sql`select a.held_until, p.id from focus_group_quota_assignments a join focus_group_members m on m.id=a.member_id left join focus_group_payment_intents p on p.member_id=m.id where m.bot_key=${scope} and m.telegram_user_id=13`,
      )
    ).rows[0],
  ).toEqual({ held_until: null, id: null });
});

it("frees capacity only after all confirmed value and unresolved installments have been reconciled", async () => {
  const run = (q: ReturnType<typeof sql>) => db.db.execute(q);
  const reserve = async (id: number, plan = "full", part = 1) =>
    (
      await run(
        sql`select id from fg_reserve_quota_payment(${scope},${id},${plan},${part}::smallint)`,
      )
    ).rows[0]!.id as string;
  const capture = async (intent: string, payment: string, minor: number) => {
    await run(sql`select fg_begin_dispatch(${intent},1)`);
    await run(sql`select fg_bind_provider_payment(${intent},${payment},1)`);
    await run(
      sql`select fg_record_provider_capture(${intent},${payment},${minor}::bigint,'RUB',now())`,
    );
  };
  await capture(await reserve(1), "full-quota", 4800000);
  await capture(await reserve(2, "split"), "split-first", 2500000);
  const other = await reserve(2, "split", 2);
  await run(sql`select fg_begin_dispatch(${other},1)`);
  await run(sql`select fg_bind_provider_payment(${other},'pending-second',1)`);
  await capture(await reserve(3, "split"), "split-3-first", 2500000);
  await capture(await reserve(3, "split", 2), "split-3-second", 2500000);
  for (let id = 4; id <= 10; id++) await reserve(id);
  await expect(reserve(11)).rejects.toThrow();

  await run(
    sql`select fg_record_provider_refund('full-quota','partial',100,now())`,
  );
  await expect(reserve(11)).rejects.toThrow();
  await run(
    sql`select fg_record_provider_refund('full-quota','remainder',4799900,now())`,
  );
  await reserve(11);
  await run(
    sql`select fg_record_provider_refund('split-first','ref-first',2500000,now())`,
  );
  await run(
    sql`select fg_record_provider_refund('split-3-first','ref-3-first',2500000,now())`,
  );
  await expect(reserve(12)).rejects.toThrow();
  await run(
    sql`update focus_group_payment_intents set attempt=attempt+1,attempt_key=gen_random_uuid(),provider_payment_id=null where id=${other}`,
  );
  await reserve(12);
  await expect(reserve(13)).rejects.toThrow();
  await run(
    sql`select fg_record_provider_refund('split-3-second','ref-3-second',2500000,now())`,
  );
  await reserve(13);
});
