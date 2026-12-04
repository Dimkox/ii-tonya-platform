import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { startTestPostgres, type TestDatabase } from "../testkit/postgres.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await startTestPostgres();
  await db.migrate();
  const dates = await db.db
    .execute(sql`select fg_first_enrollment_deadline()=timestamptz '2026-12-26 00:00:00+03'-interval '1 microsecond' as first,
    fg_second_deadline(timestamptz '2027-01-20 12:00+03')=timestamptz '2027-01-26 00:00+03'-interval '1 microsecond' as final`);
  expect(dates.rows[0]).toEqual({ first: true, final: true });
  // Move only the closed campaign calendar in this private, per-test database.
  await db.db.execute(
    sql`create or replace function fg_first_enrollment_deadline() returns timestamptz language sql stable as $$select now()+interval '60 days'$$`,
  );
  await db.db.execute(
    sql`create or replace function fg_second_deadline(first_capture timestamptz) returns timestamptz language sql immutable as $$select first_capture+interval '504 hours'$$`,
  );
});
afterAll(async () => {
  await db?.stop();
});

it("serializes the last place and preserves a dispatched seat across expiration, repeat checkout and installment two", async () => {
  const scope = "quota-race";
  const run = (query: ReturnType<typeof sql>) => db.db.execute(query);
  await run(sql`insert into focus_group_members (bot_key,telegram_user_id,source_type)
    select ${scope},i,'SELF_SERVICE' from generate_series(1,13) i`);
  for (const name of ["first", "second"])
    await run(sql`select fg_set_quota(${scope},${name},10,99)`);
  for (let id = 1; id <= 13; id++)
    await run(
      sql`select fg_assign_quota(${scope},${id},${id === 13 ? "second" : "first"},99)`,
    );
  const reserve = async (id: number, part = 1) =>
    (
      await run(
        sql`select id from fg_reserve_quota_payment(${scope},${id},'split',${part}::smallint)`,
      )
    ).rows[0]!.id as string;
  for (let id = 1; id <= 9; id++) await reserve(id);
  const contenders = await Promise.allSettled([reserve(10), reserve(11)]);
  expect(contenders.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(contenders.filter((x) => x.status === "rejected")).toHaveLength(1);
  const first = await reserve(1);
  expect(await reserve(1)).toBe(first);
  await run(sql`select fg_begin_dispatch(${first},1)`);
  await run(
    sql`update focus_group_quota_assignments set held_until=now()-interval '1 minute' where member_id=(select member_id from focus_group_payment_intents where id=${first})`,
  );
  await expect(reserve(12)).rejects.toThrow();
  await run(sql`select fg_bind_provider_payment(${first},'bound-payment',1)`);
  await run(
    sql`select fg_record_provider_capture(${first},'bound-payment',2500000,'RUB',now())`,
  );
  await reserve(1, 2);
  await reserve(13);
  await run(
    sql`update focus_group_quota_assignments set held_until=now()-interval '1 minute' where member_id=(select id from focus_group_members where bot_key=${scope} and telegram_user_id=2)`,
  );
  await reserve(12);
  await expect(
    run(
      sql`select fg_begin_dispatch((select p.id from focus_group_payment_intents p join focus_group_members m on m.id=p.member_id where m.bot_key=${scope} and m.telegram_user_id=2),1)`,
    ),
  ).rejects.toThrow();
});

it("collects a second payment during the 72-hour grace period, and reconciles late notifications before freeing capacity", async () => {
  const scope = "quota-grace";
  const run = (query: ReturnType<typeof sql>) => db.db.execute(query);
  await run(sql`select fg_set_quota(${scope},'practice',10,99)`);
  for (const id of [1, 2, 3, 4]) {
    await run(
      sql`insert into focus_group_members(bot_key,telegram_user_id,source_type) values(${scope},${id},'SELF_SERVICE')`,
    );
    await run(sql`select fg_assign_quota(${scope},${id},'practice',99)`);
    const first = (
      await run(
        sql`select id from fg_reserve_quota_payment(${scope},${id},'split',1::smallint)`,
      )
    ).rows[0]!.id as string;
    await run(sql`select fg_begin_dispatch(${first},1)`);
    await run(
      sql`select fg_bind_provider_payment(${first},${"grace-first-" + id},1)`,
    );
    await run(
      sql`select fg_record_provider_capture(${first},${"grace-first-" + id},2500000,'RUB',now()-interval '22 days')`,
    );
    const second = (
      await run(
        sql`select id,member_id,expires_at from fg_reserve_quota_payment(${scope},${id},'split',2::smallint)`,
      )
    ).rows[0]!;
    expect(
      (
        await run(
          sql`select fg_installments_current(${second.member_id}::uuid,now()) as enabled`,
        )
      ).rows[0]?.enabled,
    ).toBe(false);
    if (id === 1) {
      await run(sql`select fg_begin_dispatch(${second.id}::uuid,1)`);
      await run(
        sql`select fg_bind_provider_payment(${second.id}::uuid,'grace-second',1)`,
      );
      await run(
        sql`select fg_record_provider_capture(${second.id}::uuid,'grace-second',2500000,'RUB',now())`,
      );
      expect(
        (
          await run(
            sql`select fg_installments_current(${second.member_id}::uuid,now()) as enabled`,
          )
        ).rows[0]?.enabled,
      ).toBe(true);
      continue;
    }
    if (id >= 3) {
      await run(sql`select fg_begin_dispatch(${second.id}::uuid,1)`);
      await run(
        sql`select fg_bind_provider_payment(${second.id}::uuid,${"delayed-" + id},1)`,
      );
    }
    // Move the persisted observations forward to simulate worker restart after the deadline.
    await run(
      sql`update focus_group_payment_intents set captured_at=now()-interval '25 days' where id=${first}`,
    );
    await run(
      sql`update focus_group_payment_intents set expires_at=now()-interval '1 day' where id=${second.id}::uuid`,
    );
    await expect(
      run(
        sql`select fg_reserve_quota_payment(${scope},${id},'split',2::smallint)`,
      ),
    ).rejects.toThrow();
    await run(sql`select fg_annul_overdue(${scope})`);
    const annulled = async () =>
      (
        await run(
          sql`select annulled_at is not null as canceled from focus_group_quota_assignments where member_id=${second.member_id}::uuid`,
        )
      ).rows[0]?.canceled;
    expect(await annulled()).toBe(id === 2);
    if (id >= 3) {
      const observed =
        id === 3 ? sql`expires_at` : sql`expires_at+interval '1 microsecond'`;
      await run(
        sql`select fg_record_provider_capture(id,${"delayed-" + id},amount_minor,'RUB',${observed}) from focus_group_payment_intents where id=${second.id}::uuid`,
      );
      await run(sql`select fg_annul_overdue(${scope})`);
      expect(await annulled()).toBe(id === 4);
      expect(
        (
          await run(
            sql`select fg_installments_current(${second.member_id}::uuid,now()) as enabled`,
          )
        ).rows[0]?.enabled,
      ).toBe(id === 3);
    }
  }
});
