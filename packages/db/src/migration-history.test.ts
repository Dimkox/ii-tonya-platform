import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultMigrationsFolder,
  migrateDb,
  type DrizzleDb,
} from "./client.js";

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
  it("accepts only the reviewed focus-group migration sequence on rollback", async () => {
    const migrator = await vi.importActual<
      typeof import("drizzle-orm/migrator")
    >("drizzle-orm/migrator");
    const bundled = migrator.readMigrationFiles({
      migrationsFolder: defaultMigrationsFolder,
    });
    expect(bundled).toHaveLength(98);
    readMigrationFiles.mockReturnValue(bundled);
    const prefix = bundled.map((migration) => ({
      hash: migration.hash,
      created_at: String(migration.folderMillis),
    }));
    const focusGroup = {
      hash: "af47f8adaceadfb59c09880defac7064feb5a29aec2648a35a5c49551cdf5262",
      created_at: "1793152800029",
    };
    const consultations = {
      hash: "101a82d95e30b5b332f27ed23a2edab913a3b2081bca559916f0d5c826c92790",
      created_at: "1793152800030",
    };
    const benefitTerms = {
      hash: "8834c31533facd04286d9223a8b093503d5c0ee1a78bdc678c0b4394cd84c13a",
      created_at: "1793152800031",
    };
    const quotas = {
      hash: "139d1e99f164ee0c724a885c45e20edcdabb55f95bdc599e384dab77ad8355b7",
      created_at: "1793152800032",
    };
    const accepted = [...prefix, focusGroup];
    const withConsultations = [...accepted, consultations];
    const withBenefitTerms = [...withConsultations, benefitTerms];
    const withQuotas = [...withBenefitTerms, quotas];
    await migrateDb(database(true, true, prefix).db, defaultMigrationsFolder);
    expect(migrate).toHaveBeenCalledTimes(1);
    migrate.mockClear();

    for (const history of [
      accepted,
      withConsultations,
      withBenefitTerms,
      withQuotas,
    ]) {
      await migrateDb(
        database(true, true, history).db,
        defaultMigrationsFolder,
      );
      await expect(
        migrateDb(database(true, false, history).db, defaultMigrationsFolder),
      ).rejects.toThrow("migration_history_reconciliation_required");
    }
    expect(migrate).not.toHaveBeenCalled();

    for (const invalid of [
      [...prefix, { ...focusGroup, hash: "unexpected" }],
      [
        ...prefix,
        {
          ...focusGroup,
          hash: "8c7918c3c7a0efe3d32de29551098712a6b6cfdb55395fb4e24331a6e491d0bc",
        },
      ],
      [...prefix, { ...focusGroup, created_at: "1793152800030" }],
      [prefix[1]!, ...accepted.slice(1)],
      [{ ...prefix[0]!, created_at: "0" }, ...accepted.slice(1)],
      [...prefix.slice(0, -1), focusGroup],
      [...accepted, focusGroup],
      [...prefix, consultations],
      [...prefix, consultations, focusGroup],
      [...accepted, { ...consultations, hash: "unexpected" }],
      [...accepted, { ...consultations, created_at: focusGroup.created_at }],
      [...prefix, { ...focusGroup, hash: "unexpected" }, consultations],
      [prefix[1]!, ...withConsultations.slice(1)],
      [...withConsultations, consultations],
      [...accepted, benefitTerms],
      [...withConsultations, { ...benefitTerms, hash: "unexpected" }],
      [
        ...withConsultations,
        { ...benefitTerms, created_at: consultations.created_at },
      ],
      [...accepted, { ...consultations, hash: "unexpected" }, benefitTerms],
      [prefix[1]!, ...withBenefitTerms.slice(1)],
      [...withBenefitTerms, benefitTerms],
      [...withConsultations, quotas],
      [...withBenefitTerms, { ...quotas, hash: "unknown-quota" }],
      [...withBenefitTerms, { ...quotas, created_at: benefitTerms.created_at }],
      [
        ...withConsultations,
        { ...benefitTerms, hash: "unknown-benefit" },
        quotas,
      ],
      [prefix[1]!, ...withQuotas.slice(1)],
      [...withQuotas, quotas],
    ]) {
      await expect(
        migrateDb(database(true, true, invalid).db, defaultMigrationsFolder),
      ).rejects.toThrow("migration_history_reconciliation_required");
    }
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
