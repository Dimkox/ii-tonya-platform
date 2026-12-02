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
  it("restarts on either reviewed payout history without applying SQL", async () => {
    const expected = Array.from({ length: 95 }, (_, i) => ({
      hash: "migration-" + i,
      folderMillis: i,
    }));
    readMigrationFiles.mockReturnValue(expected);
    const history = expected.map(({ hash, folderMillis }) => ({
      hash,
      created_at: String(folderMillis),
    }));
    const review = {
      hash: "f39dae0c35f64a524978cbaa03780fdb2547823ce4a00e6998ab7bb2ec537604",
      created_at: "1793152800026",
    };
    const destination = {
      hash: "83ac9c93ca179e4bd4bfb83f870f64edf8c8ea8e4d26aa375273ff5b8d5408ae",
      created_at: "1793152800027",
    };
    await migrateDb(
      database(true, true, [...history, review]).db,
      "migrations",
    );
    await migrateDb(
      database(true, true, [...history, review, destination]).db,
      "migrations",
    );
    expect(migrate).not.toHaveBeenCalled();
    for (const invalid of [
      [...history, destination],
      [...history, destination, review],
      [...history, review, { ...destination, hash: "unknown" }],
      [...history, review, { ...destination, created_at: "1793152800028" }],
      [...history, { ...review, hash: "unknown" }, destination],
      [...history, review, destination, destination],
      [history[1]!, ...history.slice(1), review, destination],
      [...history, { ...review, hash: "unknown" }],
      [...history, { ...review, created_at: "1793152800027" }],
      [...history, review, review],
      [history[1]!, ...history.slice(1), review],
      [{ ...history[0]!, created_at: "99" }, ...history.slice(1), review],
      [...history.slice(0, -1), review],
    ]) {
      await expect(
        migrateDb(database(true, true, invalid).db, "migrations"),
      ).rejects.toThrow("migration_history_reconciliation_required");
    }
    await expect(
      migrateDb(database(true, false, [...history, review]).db, "migrations"),
    ).rejects.toThrow("migration_history_reconciliation_required");
    expect(migrate).not.toHaveBeenCalled();
  });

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
