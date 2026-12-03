import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { focusGroupPaymentIntents } from "./focus-group.js";
import { users } from "./identity.js";
import { expertFirstResidencySettlements } from "./expert-residency.js";

export const partnersLmTemp = pgTable(
  "partners_lm_temp",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tgUserId: bigint("tg_user_id", { mode: "bigint" }),
    botKey: text("bot_key").notNull(),
    promoCode: text("promo_code"),
    status: text("status").notNull().default("ACTIVE_GUEST"),
    isCurrent: boolean("is_current").notNull().default(true),
    consentPdGiven: boolean("consent_pd_given").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    unblockDate: timestamp("unblock_date", { withTimezone: true }),
  },
  (t) => [
    check(
      "partners_lm_temp_bot_key_check",
      sql`length(bot_key) >= 1 AND length(bot_key) <= 128`,
    ),
    check("partners_lm_temp_check", sql`is_current OR status = 'CLOSED'::text`),
    check(
      "partners_lm_temp_check1",
      sql`NOT is_current OR tg_user_id IS NOT NULL AND promo_code IS NOT NULL`,
    ),
    check("partners_lm_temp_consent_pd_given_check", sql`consent_pd_given`),
    check(
      "partners_lm_temp_promo_code_check",
      sql`promo_code ~ '^LM_[0-9]+_[A-F0-9]{16}$'::text`,
    ),
    check(
      "partners_lm_temp_status_check",
      sql`status = ANY (ARRAY['ACTIVE_GUEST'::text, 'PENDING_APPROVAL'::text, 'CONTRACTED'::text, 'TERMINATED_PENDING_PAYMENT'::text, 'CLOSED'::text])`,
    ),
    check("partners_lm_temp_tg_user_id_check", sql`tg_user_id > 0`),
    unique("partners_lm_temp_promo_code_key").on(t.promoCode),
    uniqueIndex("partners_lm_current_tg")
      .on(t.tgUserId)
      .where(sql`is_current`),
  ],
);

export const lmContractRequests = pgTable(
  "lm_contract_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id").notNull(),
    fields: jsonb("fields").notNull(),
    state: text("state").notNull().default("awaiting_scan"),
    fileId: text("file_id"),
    mediaType: text("media_type"),
    reason: text("reason"),
    actorTg: bigint("actor_tg", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      "lm_contract_requests_check",
      sql`(state <> ALL (ARRAY['approved'::text, 'pending'::text])) OR file_id IS NOT NULL AND media_type IS NOT NULL`,
    ),
    check(
      "lm_contract_requests_fields_check",
      sql`jsonb_typeof(fields) = 'object'::text`,
    ),
    check(
      "lm_contract_requests_media_type_check",
      sql`media_type = ANY (ARRAY['photo'::text, 'document'::text])`,
    ),
    check(
      "lm_contract_requests_state_check",
      sql`state = ANY (ARRAY['awaiting_scan'::text, 'pending'::text, 'changes_requested'::text, 'rejected'::text, 'approved'::text, 'erased'::text])`,
    ),
    foreignKey({
      name: "lm_contract_requests_partner_id_fkey",
      columns: [t.partnerId],
      foreignColumns: [partnersLmTemp.id],
    }),
    uniqueIndex("lm_contract_open")
      .on(t.partnerId)
      .where(sql`(state <> ALL (ARRAY['rejected'::text, 'erased'::text]))`),
  ],
);

export const partnersLmActive = pgTable(
  "partners_lm_active",
  {
    partnerId: uuid("partner_id").primaryKey(),
    contractId: uuid("contract_id").notNull(),
    tgUserId: bigint("tg_user_id", { mode: "bigint" }),
    fullName: text("full_name").notNull(),
    inn: text("inn").notNull(),
    taxStatus: text("tax_status").notNull(),
    region: text("region").notNull(),
    email: text("email").notNull(),
    phoneNumber: text("phone_number").notNull(),

    lmCardId: uuid("lm_card_id"),
    lmCardLast4: text("lm_card_last4"),
    lmCardBank: text("lm_card_bank"),
    lmCardEnvelope: text("lm_card_envelope"),
    contractScanFileId: text("contract_scan_file_id").notNull(),
    adminApprovedAt: timestamp("admin_approved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "lm_card_envelope_consistent",
      sql`(num_nonnulls(lm_card_id, lm_card_last4, lm_card_bank, lm_card_envelope) = ANY (ARRAY[0, 4])) AND lm_card_last4 ~ '^[0-9]{4}$'::text AND length(lm_card_bank) >= 1 AND length(lm_card_bank) <= 160 AND length(lm_card_envelope) >= 40 AND length(lm_card_envelope) <= 256`,
    ),
    foreignKey({
      name: "partners_lm_active_contract_id_fkey",
      columns: [t.contractId],
      foreignColumns: [lmContractRequests.id],
    }),
    foreignKey({
      name: "partners_lm_active_partner_id_fkey",
      columns: [t.partnerId],
      foreignColumns: [partnersLmTemp.id],
    }),
    unique("partners_lm_active_contract_id_key").on(t.contractId),
  ],
);

export const lmAttributions = pgTable(
  "lm_attributions",
  {
    tgUserId: bigint("tg_user_id", { mode: "bigint" }).primaryKey(),
    botKey: text("bot_key").notNull(),
    partnerId: uuid("partner_id").notNull(),
    residentUserId: uuid("resident_user_id"),
    clickedAt: timestamp("clicked_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    registeredAt: timestamp("registered_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "lm_attributions_check",
      sql`(resident_user_id IS NULL) = (registered_at IS NULL)`,
    ),
    check("lm_attributions_tg_user_id_check", sql`tg_user_id > 0`),
    foreignKey({
      name: "lm_attributions_partner_id_fkey",
      columns: [t.partnerId],
      foreignColumns: [partnersLmTemp.id],
    }),
    foreignKey({
      name: "lm_attributions_resident_user_id_fkey",
      columns: [t.residentUserId],
      foreignColumns: [users.id],
    }),
    unique("lm_attributions_resident_user_id_key").on(t.residentUserId),
    index("lm_attribution_partner").on(t.partnerId),
  ],
);

export const lmPayoutRequests = pgTable(
  "lm_payout_requests",
  {
    requestId: uuid("request_id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id").notNull(),
    amountRequested: numeric("amount_requested", {
      precision: 14,
      scale: 2,
    }).notNull(),
    recipientDetailsSnapshot: jsonb("recipient_details_snapshot").notNull(),
    isFinal: boolean("is_final").notNull(),
    status: text("status").notNull().default("REQUESTED"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    bankDeclinedAt: timestamp("bank_declined_at", { withTimezone: true }),
    bankDeclinedBy: bigint("bank_declined_by", { mode: "bigint" }),

    cardEnvelope: text("card_envelope"),
    cardSubmissionDigest: text("card_submission_digest"),
    cardRevealedAt: timestamp("card_revealed_at", { withTimezone: true }),
    cardRevealedBy: bigint("card_revealed_by", { mode: "bigint" }),
    cardRevealCount: integer("card_reveal_count").notNull().default(0),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedBy: bigint("reviewed_by", { mode: "bigint" }),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    actorTg: bigint("actor_tg", { mode: "bigint" }),
  },
  (t) => [
    check(
      "lm_card_reveal_consistent",
      sql`card_reveal_count = 0 AND card_revealed_at IS NULL AND card_revealed_by IS NULL OR card_reveal_count > 0 AND card_revealed_at IS NOT NULL AND card_revealed_by IS NOT NULL AND card_revealed_by > 0`,
    ),
    unique("lm_payout_requests_card_submission_digest_key").on(
      t.cardSubmissionDigest,
    ),
    check(
      "lm_payout_requests_amount_requested_check",
      sql`amount_requested >= 0::numeric`,
    ),
    check(
      "lm_payout_requests_check",
      sql`(status = 'PAID'::text) = (processed_at IS NOT NULL AND actor_tg IS NOT NULL)`,
    ),
    check(
      "lm_payout_requests_status_check",
      sql`status = ANY (ARRAY['REQUESTED'::text, 'APPROVED_BY_ADMIN'::text, 'REJECTED'::text, 'PAID'::text, 'ERASED_REVIEW'::text])`,
    ),
    check(
      "lm_payout_requests_bank_decline_check",
      sql`(bank_declined_at IS NULL) = (bank_declined_by IS NULL) AND (bank_declined_at IS NULL OR status = 'REJECTED'::text AND reviewed_at IS NOT NULL AND bank_declined_at >= reviewed_at)`,
    ),
    check(
      "lm_payout_requests_bank_declined_by_check",
      sql`bank_declined_by > 0`,
    ),
    check("lm_payout_requests_reviewed_by_check", sql`reviewed_by > 0`),
    check(
      "lm_payout_requests_review_check",
      sql`(reviewed_at IS NULL) = (reviewed_by IS NULL) AND ((status <> ALL (ARRAY['APPROVED_BY_ADMIN'::text, 'REJECTED'::text])) OR reviewed_at IS NOT NULL) AND (status <> 'REQUESTED'::text OR reviewed_at IS NULL)`,
    ),
    foreignKey({
      name: "lm_payout_requests_partner_id_fkey",
      columns: [t.partnerId],
      foreignColumns: [partnersLmActive.partnerId],
    }),
    unique("lm_payout_requests_request_id_partner_id_key").on(
      t.requestId,
      t.partnerId,
    ),
    uniqueIndex("lm_payout_one_open")
      .on(t.partnerId)
      .where(
        sql`(status = ANY (ARRAY['REQUESTED'::text, 'APPROVED_BY_ADMIN'::text]))`,
      ),
  ],
);

export const lmCommissionsLog = pgTable(
  "lm_commissions_log",
  {
    transactionId: uuid("transaction_id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id").notNull(),
    residentUserId: uuid("resident_user_id").notNull(),
    firstSettlementId: uuid("first_settlement_id"),
    waveIntentId: uuid("wave_intent_id"),
    deferredInvoiceId: uuid("deferred_invoice_id"),
    focusGroupPaymentId: uuid("focus_group_payment_id"),
    amount: numeric("amount", { precision: 14, scale: 2 })
      .notNull()
      .default("1000"),
    currency: text("currency").notNull().default("RUB"),
    paymentStatus: text("payment_status").notNull().default("ACCRUED"),
    payoutBatchId: uuid("payout_batch_id"),
    confirmedPaymentAt: timestamp("confirmed_payment_at", {
      withTimezone: true,
    }),
    refundedAt: timestamp("refunded_at", { withTimezone: true }),
    refundTimingUnderReview: boolean("refund_timing_under_review")
      .notNull()
      .default(false),
    dateCreated: timestamp("date_created", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check("lm_commissions_log_amount_check", sql`amount = 1000::numeric`),
    check(
      "lm_commission_one_payment",
      sql`num_nonnulls(first_settlement_id, wave_intent_id, deferred_invoice_id, focus_group_payment_id) = 1`,
    ),
    check(
      "lm_commissions_log_check1",
      sql`(payment_status = 'ACCRUED'::text) = (payout_batch_id IS NULL)`,
    ),
    check("lm_commissions_log_currency_check", sql`currency = 'RUB'::text`),
    check(
      "lm_commissions_log_payment_status_check",
      sql`payment_status = ANY (ARRAY['ACCRUED'::text, 'IN_BATCH'::text, 'PAID'::text])`,
    ),
    foreignKey({
      name: "lm_commissions_log_first_settlement_id_fkey",
      columns: [t.firstSettlementId],
      foreignColumns: [expertFirstResidencySettlements.id],
    }),
    foreignKey({
      name: "lm_commissions_log_partner_id_fkey",
      columns: [t.partnerId],
      foreignColumns: [partnersLmTemp.id],
    }),
    foreignKey({
      name: "lm_commissions_log_payout_batch_id_partner_id_fkey",
      columns: [t.payoutBatchId, t.partnerId],
      foreignColumns: [lmPayoutRequests.requestId, lmPayoutRequests.partnerId],
    }),
    foreignKey({
      name: "lm_commissions_log_resident_user_id_fkey",
      columns: [t.residentUserId],
      foreignColumns: [users.id],
    }),
    unique("lm_commissions_log_resident_user_id_key").on(t.residentUserId),
    unique("lm_commissions_log_first_settlement_id_key").on(
      t.firstSettlementId,
    ),
    foreignKey({
      name: "lm_commissions_log_focus_group_payment_id_fkey",
      columns: [t.focusGroupPaymentId],
      foreignColumns: [focusGroupPaymentIntents.id],
    }),
    unique("lm_commissions_log_focus_group_payment_id_key").on(
      t.focusGroupPaymentId,
    ),
    unique("lm_commissions_log_wave_intent_id_key").on(t.waveIntentId),
    unique("lm_commissions_log_deferred_invoice_id_key").on(
      t.deferredInvoiceId,
    ),
    index("lm_commissions_partner").on(t.partnerId, t.paymentStatus),
  ],
);

export const lmProviderRefundTimes = pgTable(
  "lm_provider_refund_times",
  {
    providerRefundId: text("provider_refund_id").primaryKey(),
    sourceId: uuid("source_id").notNull(),
    sourceKind: text("source_kind").notNull(),
    providerCreatedAt: timestamp("provider_created_at", {
      withTimezone: true,
    }).notNull(),
  },
  () => [
    check(
      "lm_provider_refund_times_source_kind_check",
      sql`source_kind = ANY (ARRAY['wave'::text, 'deferred'::text])`,
    ),
    check(
      "lm_provider_refund_times_provider_created_at_check",
      sql`isfinite(provider_created_at)`,
    ),
  ],
);

export const lmEvents = pgTable(
  "lm_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    tgUserId: bigint("tg_user_id", { mode: "bigint" }).notNull(),
    requestId: uuid("request_id").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "lm_events_kind_check",
      sql`kind = ANY (ARRAY['staff_contract'::text, 'staff_scan'::text, 'staff_help'::text, 'staff_payout'::text, 'promo_approved'::text, 'promo_rejected'::text, 'promo_docs'::text, 'promo_paid'::text, 'promo_threshold'::text, 'promo_accrued'::text, 'staff_payout_approved'::text, 'promo_payout_rejected'::text])`,
    ),
    uniqueIndex("lm_event_one_accrual_notice")
      .on(t.requestId)
      .where(sql`(kind = 'promo_accrued'::text)`),
    index("lm_events_pending")
      .on(t.createdAt, t.id)
      .where(sql`(delivered_at IS NULL)`),
  ],
);

export const lmPromoDialogs = pgTable(
  "lm_promo_dialogs",
  {
    botId: text("bot_id").notNull(),
    tgUserId: bigint("tg_user_id", { mode: "bigint" }).notNull(),
    step: text("step").notNull().default("idle"),
    attempts: integer("attempts").notNull().default(0),
    draft: jsonb("draft").notNull().default({}),
  },
  (t) => [
    check("lm_promo_dialogs_attempts_check", sql`attempts >= 0`),
    primaryKey({
      name: "lm_promo_dialogs_pkey",
      columns: [t.botId, t.tgUserId],
    }),
  ],
);

export const lmPromoUpdates = pgTable(
  "lm_promo_updates",
  {
    botId: text("bot_id").notNull(),
    updateId: bigint("update_id", { mode: "bigint" }).notNull(),
    continueEnrollment: boolean("continue_enrollment").notNull().default(false),
  },
  (t) => [
    primaryKey({
      name: "lm_promo_updates_pkey",
      columns: [t.botId, t.updateId],
    }),
  ],
);
