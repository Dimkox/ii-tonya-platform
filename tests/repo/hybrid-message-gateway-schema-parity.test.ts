import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "packages/db/migrations/0034_hybrid_message_gateway_b1.sql",
  "utf8",
);
const integrationSchema = readFileSync(
  "packages/db/src/schema/integration.ts",
  "utf8",
);
describe("B1 schema/migration parity", () => {
  it("uses bot-scoped inbound uniqueness and matching identity indexes", () => {
    expect(migration).toContain(
      "UNIQUE(provider, bot_key, provider_update_id)",
    );
    expect(migration).toContain("WHERE bot_key IS NULL");
    expect(migration).toContain(
      "WHERE provider = 'telegram' AND bot_key IS NOT NULL AND external_chat_id IS NOT NULL AND status = 'active'",
    );
    expect(migration).toContain(
      "CONSTRAINT \"dialogue_inbound_expiry_check\" CHECK (expires_at = created_at + interval '30 days')",
    );
    expect(migration).toContain(
      'CREATE INDEX "dialogue_inbound_dialogue_idx" ON dialogue_inbound(dialogue_id, created_at)',
    );
    expect(migration).toContain(
      'CREATE INDEX "dialogue_inbound_expiry_idx" ON dialogue_inbound(expires_at, id)',
    );
  });
  it("journals B1 exactly once and advances through the current schema", () => {
    const journal = JSON.parse(
      readFileSync("packages/db/migrations/meta/_journal.json", "utf8"),
    ) as { entries: { idx: number; tag: string }[] };
    expect(
      journal.entries.filter(
        (entry) => entry.tag === "0034_hybrid_message_gateway_b1",
      ),
    ).toHaveLength(1);
    expect(journal.entries.filter((entry) => entry.idx === 41)).toEqual([
      {
        idx: 41,
        version: "7",
        when: 1791504000000,
        tag: "0041_client_erasure_requests",
        breakpoints: true,
      },
    ]);
    expect(journal.entries.filter((entry) => entry.idx === 75)).toEqual([
      {
        idx: 75,
        version: "7",
        when: 1793152800006,
        tag: "0075_resident_lifecycle_completion",
        breakpoints: true,
      },
    ]);
    expect(journal.entries.slice(87)).toEqual([
      {
        idx: 87,
        version: "7",
        when: 1793152800018,
        tag: "0087_expert_promo_funnel_state",
        breakpoints: true,
      },
      {
        idx: 88,
        version: "7",
        when: 1793152800019,
        tag: "0088_expert_promo_funnel_gift_timer",
        breakpoints: true,
      },
      {
        idx: 89,
        version: "7",
        when: 1793152800020,
        tag: "0089_referral_first_attribution",
        breakpoints: true,
      },
      {
        idx: 90,
        version: "7",
        when: 1793152800021,
        tag: "0090_planerka_test_purge",
        breakpoints: true,
      },
      {
        idx: 91,
        version: "7",
        when: 1793152800022,
        tag: "0091_expert_service_offer",
        breakpoints: true,
      },
      {
        idx: 92,
        version: "7",
        when: 1793152800023,
        tag: "0092_expert_promo_reminder_receipt",
        breakpoints: true,
      },
      {
        idx: 93,
        version: "7",
        when: 1793152800024,
        tag: "0093_lead_manager",
        breakpoints: true,
      },
      {
        idx: 94,
        version: "7",
        when: 1793152800025,
        tag: "0094_lead_manager_accrual_notice",
        breakpoints: true,
      },
      {
        idx: 95,
        version: "7",
        when: 1793152800026,
        tag: "0095_lead_manager_payout_review",
        breakpoints: true,
      },
      {
        idx: 96,
        version: "7",
        when: 1793152800027,
        tag: "0096_lead_manager_card_destination",
        breakpoints: true,
      },
      {
        idx: 97,
        version: "7",
        when: 1793152800028,
        tag: "0097_lead_manager_commission_hold",
        breakpoints: true,
      },
      {
        idx: 98,
        version: "7",
        when: 1793152800029,
        tag: "0098_focus_group_sales_manager",
        breakpoints: true,
      },
      {
        idx: 99,
        version: "7",
        when: 1793152800030,
        tag: "0099_focus_group_consultations",
        breakpoints: true,
      },
      {
        idx: 100,
        version: "7",
        when: 1793152800031,
        tag: "0100_focus_group_benefit_terms",
        breakpoints: true,
      },
      {
        idx: 101,
        version: "7",
        when: 1793152800032,
        tag: "0101_focus_group_category_quota",
        breakpoints: true,
      },
      {
        idx: 102,
        version: "7",
        when: 1793152800033,
        tag: "0102_focus_group_manager_contracts_and_receipts",
        breakpoints: true,
      },
      {
        idx: 103,
        version: "7",
        when: 1793152800034,
        tag: "0103_focus_group_short_manager_codes",
        breakpoints: true,
      },
      {
        idx: 104,
        version: "7",
        when: 1793152800035,
        tag: "0104_focus_group_twenty_seats",
        breakpoints: true,
      },
      {
        idx: 105,
        version: "7",
        when: 1793152800036,
        tag: "0105_expert_promo_short_codes",
        breakpoints: true,
      },
    ]);
  });
  it("mirrors every B3 policy numeric and derived-cost bound in Drizzle", () => {
    expect(integrationSchema).toContain(
      "${table.globalCapRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.globalWarningRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.globalSoftRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.perUserWarningRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.perUserSoftRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.perUserHardRubMinor}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.officialUsdRubQuoteMicros}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.usdMicrosPerRequest}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.usdMicrosPerUnit}<=999999999999",
    );
    expect(integrationSchema).toContain(
      "${table.worstCaseBillableUnits}<=1000000",
    );
    expect(integrationSchema).toContain("${derivedWorstCaseRubMinor}>0");
    expect(integrationSchema).toContain(
      "${derivedWorstCaseRubMinor}<=999999999999",
    );
  });
});
