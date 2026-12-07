import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { partnersLmTemp } from "./lead-manager.js";
import { users } from "./identity.js";

export const focusGroupSalesManagers = pgTable(
  "focus_group_sales_managers",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    botKey: text("bot_key").notNull(),

    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    shortNumber: integer("short_number")
      .generatedAlwaysAsIdentity({ minValue: 0, startWith: 0, maxValue: 9999 })
      .notNull(),
    promoCode: text("promo_code")
      .default(
        sql`'MP_FG_' || upper(replace(gen_random_uuid()::text, '-', ''))`,
      )
      .notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    consentGivenAt: timestamp("consent_given_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique("focus_group_sales_managers_bot_key_telegram_user_id_key").on(
      table.botKey,
      table.telegramUserId,
    ),
    unique("focus_group_sales_managers_short_number_key").on(table.shortNumber),
    unique("focus_group_sales_managers_promo_code_key").on(table.promoCode),
    check(
      "focus_group_sales_managers_bot_key_check",
      sql`(length(bot_key) >= 1) AND (length(bot_key) <= 128)`,
    ),
    check(
      "focus_group_sales_managers_telegram_user_id_check",
      sql`telegram_user_id > 0`,
    ),
  ],
);

export const focusGroupManagerContracts = pgTable(
  "focus_group_manager_contracts",
  {
    managerId: uuid("manager_id")
      .primaryKey()
      .references(() => focusGroupSalesManagers.id),
    fullName: text("full_name").notNull(),
    inn: text().notNull(),
    signedOn: date("signed_on").notNull(),
    contractRef: text("contract_ref").notNull(),
    publicName: text("public_name"),
    publicNameApproved: boolean("public_name_approved")
      .default(false)
      .notNull(),
  },
  () => [
    check(
      "focus_group_manager_contracts_full_name_check",
      sql`length(trim(full_name)) between 2 and 200 and full_name !~ '[[:cntrl:]]'`,
    ),
    check(
      "focus_group_manager_contracts_inn_check",
      sql`inn ~ '^([0-9]{10}|[0-9]{12})$'`,
    ),
    check(
      "focus_group_manager_contracts_signed_on_check",
      sql`isfinite(signed_on)`,
    ),
    check(
      "focus_group_manager_contracts_contract_ref_check",
      sql`contract_ref ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'`,
    ),
    check(
      "fg_contract_public_name",
      sql`(public_name is null and not public_name_approved) or (public_name is not null and public_name_approved and length(trim(public_name)) between 1 and 64 and public_name !~ '[[:cntrl:][:digit:]]')`,
    ),
  ],
);

export const focusGroupMembers = pgTable(
  "focus_group_members",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    botKey: text("bot_key").notNull(),

    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    sourceType: text("source_type").notNull(),
    salesManagerId: uuid("sales_manager_id"),
    leadManagerId: uuid("lead_manager_id"),
    sourceCode: text("source_code"),
    campaignReminderDay: date("campaign_reminder_day"),
    campaignReminderAttemptAt: timestamp("campaign_reminder_attempt_at", {
      withTimezone: true,
    }),
    enrollmentClosedAt: timestamp("enrollment_closed_at", {
      withTimezone: true,
    }),
    closureNoticeAttemptAt: timestamp("closure_notice_attempt_at", {
      withTimezone: true,
    }),
    closureNoticeSentAt: timestamp("closure_notice_sent_at", {
      withTimezone: true,
    }),
    declinedAt: timestamp("declined_at", { withTimezone: true }),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.leadManagerId],
      foreignColumns: [partnersLmTemp.id],
      name: "focus_group_members_lead_manager_id_fkey",
    }),
    foreignKey({
      columns: [table.salesManagerId],
      foreignColumns: [focusGroupSalesManagers.id],
      name: "focus_group_members_sales_manager_id_fkey",
    }),
    unique("focus_group_members_bot_key_telegram_user_id_key").on(
      table.botKey,
      table.telegramUserId,
    ),
    check(
      "focus_group_members_bot_key_check",
      sql`(length(bot_key) >= 1) AND (length(bot_key) <= 128)`,
    ),
    check(
      "focus_group_members_check",
      sql`((source_type = 'MANAGER'::text) AND (sales_manager_id IS NOT NULL) AND (lead_manager_id IS NULL) AND (source_code IS NOT NULL)) OR ((source_type = 'LEAD_MANAGER'::text) AND (sales_manager_id IS NULL) AND (lead_manager_id IS NOT NULL) AND (source_code IS NOT NULL)) OR ((source_type = 'SELF_SERVICE'::text) AND (sales_manager_id IS NULL) AND (lead_manager_id IS NULL) AND (source_code IS NULL))`,
    ),
    check(
      "focus_group_members_telegram_user_id_check",
      sql`telegram_user_id > 0`,
    ),
  ],
);

export const focusGroupPaymentIntents = pgTable(
  "focus_group_payment_intents",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    memberId: uuid("member_id").notNull(),
    installment: smallint().notNull(),
    plan: text().notNull(),

    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text().default("RUB").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    payerUserId: uuid("payer_user_id"),
    providerPaymentId: text("provider_payment_id"),
    attemptKey: uuid("attempt_key"),
    dispatchStartedAt: timestamp("dispatch_started_at", { withTimezone: true }),
    attempt: integer("attempt").notNull().default(1),
    capturedAt: timestamp("captured_at", { withTimezone: true }),
    secondReceiptStatus: text("second_receipt_status"),
    secondReceiptDueAt: timestamp("second_receipt_due_at", {
      withTimezone: true,
    }),
  },
  (table) => [
    foreignKey({
      columns: [table.memberId],
      foreignColumns: [focusGroupMembers.id],
      name: "focus_group_payment_intents_member_id_fkey",
    }),
    foreignKey({
      columns: [table.payerUserId],
      foreignColumns: [users.id],
      name: "focus_group_payment_intents_payer_user_id_fkey",
    }),
    index("fg_bonus_paid_payer_idx")
      .on(table.payerUserId, table.capturedAt)
      .where(
        sql`${table.payerUserId} is not null and ${table.capturedAt} is not null and ${table.capturedAt} <= ${table.expiresAt}`,
      ),
    index("fg_second_receipt_due")
      .on(table.secondReceiptDueAt, table.id)
      .where(sql`second_receipt_status='pending'`),
    check(
      "fg_second_receipt_status",
      sql`(second_receipt_status is null and second_receipt_due_at is null) or (second_receipt_status is not null and installment=2 and captured_at is not null and ((second_receipt_status='pending' and second_receipt_due_at is not null and isfinite(second_receipt_due_at)) or (second_receipt_status in ('sending','sent','unavailable','unknown') and second_receipt_due_at is null)))`,
    ),
    unique("focus_group_payment_intents_member_id_installment_key").on(
      table.memberId,
      table.installment,
    ),
    unique("focus_group_payment_intents_provider_payment_id_key").on(
      table.providerPaymentId,
    ),
    check(
      "focus_group_payment_intents_captured_at_check",
      sql`CHECK (isfinite(captured_at`,
    ),
    check(
      "focus_group_payment_intents_check",
      sql`(captured_at IS NULL) OR (provider_payment_id IS NOT NULL)`,
    ),
    check(
      "focus_group_payment_intents_check1",
      sql`((plan = 'full'::text) AND (installment = 1) AND (amount_minor = 4800000)) OR ((plan = 'split'::text) AND (amount_minor = 2500000))`,
    ),
    check("fg_attempt_key_check", sql`(attempt=1) = (attempt_key IS NULL)`),
    check("focus_group_payment_intents_attempt_check", sql`attempt > 0`),
    check(
      "focus_group_payment_intents_currency_check",
      sql`currency = 'RUB'::text`,
    ),
    check(
      "focus_group_payment_intents_expires_at_check",
      sql`CHECK (isfinite(expires_at`,
    ),
    check(
      "focus_group_payment_intents_installment_check",
      sql`installment = ANY (ARRAY[1, 2])`,
    ),
    check(
      "focus_group_payment_intents_plan_check",
      sql`plan = ANY (ARRAY['full'::text, 'split'::text])`,
    ),
  ],
);

export const focusGroupOnboardingRequests = pgTable(
  "focus_group_onboarding_requests",
  {
    memberId: uuid("member_id").primaryKey().notNull(),

    requestedBy: bigint("requested_by", { mode: "bigint" }).notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.memberId],
      foreignColumns: [focusGroupMembers.id],
      name: "focus_group_onboarding_requests_member_id_fkey",
    }),
    check(
      "focus_group_onboarding_requests_requested_by_check",
      sql`requested_by > 0`,
    ),
  ],
);

export const focusGroupRefunds = pgTable(
  "focus_group_refunds",
  {
    providerRefundId: text("provider_refund_id").primaryKey().notNull(),
    intentId: uuid("intent_id").notNull(),

    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    providerCreatedAt: timestamp("provider_created_at", {
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    index("focus_group_refund_intent").using(
      "btree",
      table.intentId.asc().nullsLast().op("uuid_ops"),
    ),
    foreignKey({
      columns: [table.intentId],
      foreignColumns: [focusGroupPaymentIntents.id],
      name: "focus_group_refunds_intent_id_fkey",
    }),
    check("focus_group_refunds_amount_minor_check", sql`amount_minor > 0`),
    check(
      "focus_group_refunds_provider_created_at_check",
      sql`CHECK (isfinite(provider_created_at`,
    ),
    check(
      "focus_group_refunds_provider_refund_id_check",
      sql`provider_refund_id ~ '^[A-Za-z0-9_-]{1,64}$'::text`,
    ),
  ],
);

export const focusGroupChatInvites = pgTable(
  "focus_group_chat_invites",
  {
    memberId: uuid("member_id").primaryKey().notNull(),
    queuedAt: timestamp("queued_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.memberId],
      foreignColumns: [focusGroupMembers.id],
      name: "focus_group_chat_invites_member_id_fkey",
    }),
  ],
);

export const focusGroupPayoutBatches = pgTable(
  "focus_group_payout_batches",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    salesManagerId: uuid("sales_manager_id").notNull(),
    managerNoticeAt: timestamp("manager_notice_at", { withTimezone: true }),
    managerAttemptAt: timestamp("manager_attempt_at", { withTimezone: true }),
    staffNoticeAt: timestamp("staff_notice_at", { withTimezone: true }),
    staffAttemptAt: timestamp("staff_attempt_at", { withTimezone: true }),
    invalidationRecord: jsonb("invalidation_record"),
    state: text().default("READY_FOR_PAYOUT").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("focus_group_one_open_payout")
      .using("btree", table.salesManagerId.asc().nullsLast().op("uuid_ops"))
      .where(
        sql`(state = ANY (ARRAY['READY_FOR_PAYOUT'::text, 'DEFERRED'::text]))`,
      ),
    foreignKey({
      columns: [table.salesManagerId],
      foreignColumns: [focusGroupSalesManagers.id],
      name: "focus_group_payout_batches_sales_manager_id_fkey",
    }),
    check(
      "focus_group_payout_batches_state_check",
      sql`state = ANY (ARRAY['READY_FOR_PAYOUT'::text, 'DEFERRED'::text, 'PAID_TO_MANAGER'::text, 'INVALIDATED'::text])`,
    ),
  ],
);

export const focusGroupPayoutItems = pgTable(
  "focus_group_payout_items",
  {
    memberId: uuid("member_id").primaryKey().notNull(),
    batchId: uuid("batch_id").notNull(),

    commissionMinor: bigint("commission_minor", { mode: "bigint" }).notNull(),
  },
  (table) => [
    index("focus_group_payout_items_batch").using(
      "btree",
      table.batchId.asc().nullsLast().op("uuid_ops"),
    ),
    foreignKey({
      columns: [table.batchId],
      foreignColumns: [focusGroupPayoutBatches.id],
      name: "focus_group_payout_items_batch_id_fkey",
    }),
    foreignKey({
      columns: [table.memberId],
      foreignColumns: [focusGroupMembers.id],
      name: "focus_group_payout_items_member_id_fkey",
    }),
    check(
      "focus_group_payout_items_commission_minor_check",
      sql`commission_minor = ANY (ARRAY[(1200000)::bigint, (1250000)::bigint])`,
    ),
  ],
);

export const focusGroupSaleNotices = pgTable(
  "focus_group_sale_notices",
  {
    intentId: uuid("intent_id").primaryKey().notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.intentId],
      foreignColumns: [focusGroupPaymentIntents.id],
      name: "focus_group_sale_notices_intent_id_fkey",
    }),
  ],
);

export const focusGroupPayoutRuns = pgTable(
  "focus_group_payout_runs",
  {
    botKey: text("bot_key").notNull(),
    businessDate: date("business_date").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.botKey, table.businessDate],
      name: "focus_group_payout_runs_pkey",
    }),
  ],
);

export const focusGroupPayoutDecisions = pgTable(
  "focus_group_payout_decisions",
  {
    batchId: uuid("batch_id").notNull(),
    action: text().notNull(),

    actorTg: bigint("actor_tg", { mode: "bigint" }).notNull(),
    reason: text(),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.batchId],
      foreignColumns: [focusGroupPayoutBatches.id],
      name: "focus_group_payout_decisions_batch_id_fkey",
    }),
    primaryKey({
      columns: [table.batchId, table.action],
      name: "focus_group_payout_decisions_pkey",
    }),
    check(
      "focus_group_payout_decisions_action_check",
      sql`action = ANY (ARRAY['defer'::text, 'paid'::text])`,
    ),
    check("focus_group_payout_decisions_actor_tg_check", sql`actor_tg > 0`),
    check(
      "focus_group_payout_decisions_check",
      sql`((action = 'paid'::text) AND (reason IS NULL)) OR ((action = 'defer'::text) AND (reason IS NOT NULL) AND ((length(TRIM(BOTH FROM reason)) >= 1) AND (length(TRIM(BOTH FROM reason)) <= 500)))`,
    ),
  ],
);

export const focusGroupInstallmentReminders = pgTable(
  "focus_group_installment_reminders",
  {
    memberId: uuid("member_id").notNull(),
    daysBefore: smallint("days_before").notNull(),
    recipient: text().notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.memberId],
      foreignColumns: [focusGroupMembers.id],
      name: "focus_group_installment_reminders_member_id_fkey",
    }),
    primaryKey({
      columns: [table.memberId, table.daysBefore, table.recipient],
      name: "focus_group_installment_reminders_pkey",
    }),
    check(
      "focus_group_installment_reminders_days_before_check",
      sql`days_before = ANY (ARRAY['-1'::integer, 1, 7])`,
    ),
    check(
      "focus_group_installment_reminders_recipient_check",
      sql`recipient = ANY (ARRAY['participant'::text, 'staff'::text])`,
    ),
  ],
);

export const focusGroupOrganicOffers = pgTable(
  "focus_group_organic_offers",
  {
    botKey: text("bot_key").notNull(),
    userId: uuid("user_id").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({
      name: "focus_group_organic_offers_pkey",
      columns: [t.botKey, t.userId],
    }),
    foreignKey({
      name: "focus_group_organic_offers_user_id_fkey",
      columns: [t.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
    check(
      "focus_group_organic_offers_bot_key_check",
      sql`length(bot_key) >= 1 AND length(bot_key) <= 128`,
    ),
    check(
      "focus_group_organic_offers_check",
      sql`isfinite(attempted_at) AND (retry_at IS NULL OR isfinite(retry_at) AND retry_at > attempted_at)`,
    ),
    check(
      "focus_group_organic_offers_check1",
      sql`delivered_at IS NULL OR isfinite(delivered_at) AND delivered_at >= attempted_at AND retry_at IS NULL`,
    ),
  ],
);

export const focusGroupConsultations = pgTable(
  "focus_group_consultations",
  {
    memberId: uuid("member_id").primaryKey().notNull(),
    kind: text("kind").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "focus_group_consultations_member_id_fkey",
      columns: [t.memberId],
      foreignColumns: [focusGroupMembers.id],
    }).onDelete("cascade"),
    index("focus_group_consultations_pending_idx")
      .on(t.requestedAt, t.memberId)
      .where(
        sql`delivered_at IS NULL AND (attempted_at IS NULL OR retry_at IS NOT NULL)`,
      ),
    check(
      "focus_group_consultations_kind_check",
      sql`kind = ANY (ARRAY['fg_interest_self_service'::text, 'fg_question_manager'::text])`,
    ),
    check(
      "focus_group_consultations_check",
      sql`isfinite(requested_at) AND (attempted_at IS NULL OR isfinite(attempted_at) AND attempted_at >= requested_at)`,
    ),
    check(
      "focus_group_consultations_check1",
      sql`retry_at IS NULL OR attempted_at IS NOT NULL AND isfinite(retry_at) AND retry_at > attempted_at`,
    ),
    check(
      "focus_group_consultations_check2",
      sql`delivered_at IS NULL OR attempted_at IS NOT NULL AND isfinite(delivered_at) AND delivered_at >= attempted_at AND retry_at IS NULL`,
    ),
  ],
);
export const focusGroupQuotaCategories = pgTable(
  "focus_group_quota_categories",
  {
    botKey: text("bot_key").notNull(),
    category: text().notNull(),
    capacity: integer().notNull(),
    configuredBy: bigint("configured_by", { mode: "bigint" }),
    configuredByDbRole: text("configured_by_db_role"),
  },
  (t) => [
    primaryKey({ columns: [t.botKey, t.category] }),
    check(
      "focus_group_quota_categories_category_check",
      sql`length(${t.category}) between 1 and 64 and ${t.category}=btrim(${t.category})`,
    ),
    check(
      "focus_group_quota_categories_capacity_check",
      sql`${t.capacity} between 10 and 20`,
    ),
    check(
      "focus_group_quota_categories_configured_by_check",
      sql`${t.configuredBy}>0`,
    ),
    check(
      "fg_quota_configuration_source",
      sql`(${t.configuredBy} is not null and ${t.configuredByDbRole} is null) or (${t.configuredBy} is null and ${t.configuredByDbRole} is not null and ${t.configuredByDbRole} <> '')`,
    ),
  ],
);
export const focusGroupQuotaAssignments = pgTable(
  "focus_group_quota_assignments",
  {
    memberId: uuid("member_id")
      .primaryKey()
      .references(() => focusGroupMembers.id),
    botKey: text("bot_key").notNull(),
    category: text().notNull(),
    assignedBy: bigint("assigned_by", { mode: "bigint" }).notNull(),
    heldUntil: timestamp("held_until", { withTimezone: true }),
    annulledAt: timestamp("annulled_at", { withTimezone: true }),
    refundedAt: timestamp("refunded_at", { withTimezone: true }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "focus_group_quota_assignments_bot_key_category_fkey",
      columns: [t.botKey, t.category],
      foreignColumns: [
        focusGroupQuotaCategories.botKey,
        focusGroupQuotaCategories.category,
      ],
    }),
    check(
      "focus_group_quota_assignments_assigned_by_check",
      sql`${t.assignedBy}>0`,
    ),
    index("fg_quota_assignments_category_idx").on(t.botKey, t.category),
  ],
);
export const focusGroupQuotaLegacy = pgTable("focus_group_quota_legacy", {
  memberId: uuid("member_id")
    .primaryKey()
    .references(() => focusGroupMembers.id),
});
