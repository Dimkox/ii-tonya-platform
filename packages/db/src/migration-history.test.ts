import { beforeEach, describe, expect, it, vi } from "vitest";
import { migrateDb, type DrizzleDb } from "./client.js";

const { migrate, readMigrationFiles } = vi.hoisted(() => ({
  migrate: vi.fn(),
  readMigrationFiles: vi.fn(),
}));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));
vi.mock("drizzle-orm/migrator", () => ({ readMigrationFiles }));
const rows = [
  { hash: "shared", created_at: "100" },
  { hash: "tip", created_at: "200" },
];
const database = (journal: boolean, existing: boolean, applied = rows) => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ journal, existing }] });
  if (journal) execute.mockResolvedValueOnce({ rows: applied });
  return { db: { execute } as unknown as DrizzleDb, execute };
};

beforeEach(() => {
  vi.clearAllMocks();
  readMigrationFiles.mockReturnValue([
    { hash: "shared", folderMillis: 100 },
    { hash: "tip", folderMillis: 200 },
    { hash: "union", folderMillis: 300 },
  ]);
});

describe("migration history reconciliation fence", () => {
  it("allows a fresh database and a compatible tip prefix", async () => {
    await migrateDb(database(false, false).db, "migrations");
    await migrateDb(database(true, true).db, "migrations");
    expect(migrate).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      { hash: "shared", created_at: "100" },
      { hash: "old-main", created_at: "200" },
    ],
    [
      { hash: "shared", created_at: "100" },
      { hash: "rc-availability", created_at: "200" },
    ],
    [{ hash: "shared", created_at: "101" }],
    [{ hash: "tip", created_at: "200" }],
    [
      ...rows,
      { hash: "union", created_at: "300" },
      { hash: "unknown", created_at: "400" },
    ],
  ])(
    "rejects a divergent, reordered, retimestamped or unknown history before migration: %j",
    async (...applied) => {
      await expect(
        migrateDb(database(true, true, applied).db, "migrations"),
      ).rejects.toThrow("migration_history_reconciliation_required");
      expect(migrate).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "rejects an existing schema without recorded migrations (journal=%s)",
    async (journal) => {
      await expect(
        migrateDb(database(journal, true, []).db, "migrations"),
      ).rejects.toThrow("migration_history_reconciliation_required");
      expect(migrate).not.toHaveBeenCalled();
    },
  );
});

it("accepts only the exact reviewed LM journal on rollback without running a migration", async () => {
  const historical = Array.from({ length: 93 }, (_, i) => ({
    hash: "migration-" + i,
    folderMillis: i,
  }));
  readMigrationFiles.mockReturnValue(historical);
  const old = historical.map(({ hash, folderMillis }) => ({
    hash,
    created_at: String(folderMillis),
  }));
  const lm = {
    hash: "050070aca849e4e29c118368fa1dc8e3dfea306bd0373f3ba22cae26725f3ca9",
    created_at: "1793152800024",
  };
  await migrateDb(database(true, true, [...old, lm]).db, "migrations");
  expect(migrate).not.toHaveBeenCalled();
  await expect(
    migrateDb(
      database(true, true, [...old, { ...lm, hash: "unexpected" }]).db,
      "migrations",
    ),
  ).rejects.toThrow("migration_history_reconciliation_required");
  await expect(
    migrateDb(database(true, true, [...old, lm, lm]).db, "migrations"),
  ).rejects.toThrow("migration_history_reconciliation_required");
  await expect(
    migrateDb(
      database(true, true, [
        { hash: "bad", created_at: "0" },
        ...old.slice(1),
        lm,
      ]).db,
      "migrations",
    ),
  ).rejects.toThrow("migration_history_reconciliation_required");
});
