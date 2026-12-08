import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const MIGRATIONS = "packages/db/migrations";
const META = `${MIGRATIONS}/meta`;
const SCHEMA_DIR = "packages/db/src/schema";

type JournalEntry = {
  idx: number;
  when: number;
  version: string;
  tag: string;
  breakpoints: boolean;
};

// Matches `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER name` with the name bare or
// double-quoted. Repository migrations quote trigger names, so a bare-only pattern
// silently reports zero unlisted triggers (issue #86).
const TRIGGER_NAME_PATTERN =
  /create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+"?([a-z_][a-z0-9_]*)"?/gi;

const collectTriggerNames = (sql: string): string[] =>
  [...sql.matchAll(TRIGGER_NAME_PATTERN)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);

const snapshotPath = (idx: number): string =>
  `${META}/${String(idx).padStart(4, "0")}_snapshot.json`;

// Migration history is hand-authored: these entries have SQL but no Drizzle
// snapshot. The database-derived 0039 baseline closes only the latest gap;
// schema-derived generate remains prohibited. The list is a frozen
// baseline - a NEW gap fails the guard, closing one only requires shrinking it.
const MISSING_SNAPSHOT_BASELINE = [
  14, 19, 20, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37,
  38,
];

// drizzle-kit 0.31.x aborts JSON.stringify on a BigInt schema default, so
// `generate` is unusable while these exist. Pinned to make a new one loud.
const BIGINT_LITERAL_DEFAULTS_BASELINE = [
  "packages/db/src/schema/integration.ts:next_delivery_sequence",
];

// Objects that exist only in hand-authored SQL. drizzle-kit cannot emit them, so a
// schema-derived snapshot - and therefore `generate` - cannot reproduce the real
// database: a full generate already fails on `expert_jsonb_has_exact_keys`.
// Adding a new one is legitimate, but it must be listed here so the author sees that
// the migration tool cannot produce it.
const HAND_SQL_FUNCTIONS = [
  "advance_expert_card_consent_epoch",
  "audit_test_expert_lifecycle_transition",
  "booking_notification_attempt_state_valid",
  "booking_notification_context_immutable",
  "booking_notification_delivery_immutable",
  "booking_notification_fact_immutable",
  "booking_reschedule_facts_immutable",
  "clear_expert_offer_delivery_state",
  "client_booking_guard_privacy_completion",
  "client_commercial_policy_assignment_immutable",
  "early_bird_activate_projection",
  "early_bird_active_coverage_end",
  "early_bird_bind_verified_refund",
  "early_bird_candidate_observation_immutable",
  "early_bird_choice_erasure",
  "early_bird_choice_guard",
  "early_bird_commit_verified_payment",
  "early_bird_commit_verified_refund",
  "early_bird_composite_block_legacy",
  "early_bird_composite_intent_guard",
  "early_bird_composite_qualification",
  "early_bird_composite_request_guard",
  "early_bird_current_publication_valid",
  "early_bird_current_time",
  "early_bird_deactivate_partial_refund_projection",
  "early_bird_deactivate_refunded_projection",
  "early_bird_deferred_admit_send",
  "early_bird_deferred_bind_refund",
  "early_bird_deferred_bind_verified",
  "early_bird_deferred_block_competing",
  "early_bird_deferred_block_new_choice",
  "early_bird_deferred_cancel_refund",
  "early_bird_deferred_commit_refund",
  "early_bird_deferred_commit_verified",
  "early_bird_deferred_erase_contacts",
  "early_bird_deferred_invoice",
  "early_bird_deferred_payment_lookup",
  "early_bird_deferred_prepare",
  "early_bird_deferred_read_bound",
  "early_bird_deferred_read_invoice",
  "early_bird_deferred_receipt_guard",
  "early_bird_deferred_refund_blocks_invoice",
  "early_bird_deferred_refund_immutable",
  "early_bird_deferred_refund_payment",
  "early_bird_deferred_request_guard",
  "early_bird_deferred_retention_expire",
  "early_bird_deferred_retention_list",
  "early_bird_final_call_admission",
  "early_bird_final_call_check_schema",
  "early_bird_final_call_eligible",
  "early_bird_final_call_engage",
  "early_bird_final_call_enqueue",
  "early_bird_final_call_erasure",
  "early_bird_final_call_exclude",
  "early_bird_final_call_guard",
  "early_bird_final_call_late_evidence",
  "early_bird_final_call_refund_free",
  "early_bird_final_call_scan",
  "early_bird_final_call_wave_policy",
  "early_bird_final_call_worker",
  "early_bird_form_bridge_guard",
  "early_bird_form_enrollment_guard",
  "early_bird_gateway_claim",
  "early_bird_gateway_revoke",
  "early_bird_guard_admission",
  "early_bird_launch_config_immutable",
  "early_bird_launch_kit_eligible",
  "early_bird_launch_kit_erasure",
  "early_bird_launch_kit_worker",
  "early_bird_message_claim_guard",
  "early_bird_message_replacement_erasure",
  "early_bird_message_replacement_guard",
  "early_bird_native_wave_allowed",
  "early_bird_paid_workspace",
  "early_bird_positive_snapshot_erasure",
  "early_bird_positive_snapshot_guard",
  "early_bird_private.bind_verified",
  "early_bird_private.find_candidate_intent",
  "early_bird_private.find_verified_payment",
  "early_bird_private.owner_admit_send",
  "early_bird_private.owner_send_snapshot",
  "early_bird_private.public_admit",
  "early_bird_private.public_apply_result",
  "early_bird_private.public_contact_cleanup",
  "early_bird_private.public_credit_reversal_source",
  "early_bird_private.public_current_wave_end",
  "early_bird_private.public_fact_valid",
  "early_bird_private.public_financial_guard",
  "early_bird_private.public_identity_claim",
  "early_bird_private.public_identity_guard",
  "early_bird_private.public_identity_immutable",
  "early_bird_private.public_main_admit",
  "early_bird_private.public_main_prepare",
  "early_bird_private.public_main_snapshot",
  "early_bird_private.public_main_source",
  "early_bird_private.public_never_sent",
  "early_bird_private.public_onboarding_admit",
  "early_bird_private.public_onboarding_committed_matches",
  "early_bird_private.public_onboarding_current",
  "early_bird_private.public_onboarding_invoice",
  "early_bird_private.public_onboarding_pending",
  "early_bird_private.public_onboarding_prepare",
  "early_bird_private.public_onboarding_snapshot",
  "early_bird_private.public_onboarding_source",
  "early_bird_private.public_order_expiry_allowed",
  "early_bird_private.public_payment_apply_guard",
  "early_bird_private.public_payment_bind",
  "early_bird_private.public_payment_bound",
  "early_bird_private.public_payment_candidate",
  "early_bird_private.public_payment_complete",
  "early_bird_private.public_payment_expire",
  "early_bird_private.public_payment_hint",
  "early_bird_private.public_payment_observe",
  "early_bird_private.public_payment_pending",
  "early_bird_private.public_payment_resolve",
  "early_bird_private.public_prepare",
  "early_bird_private.public_refund_admit",
  "early_bird_private.public_refund_pending",
  "early_bird_private.public_refund_prepare",
  "early_bird_private.public_refund_snapshot",
  "early_bird_private.public_refund_source",
  "early_bird_private.public_request_guard",
  "early_bird_private.public_resolution",
  "early_bird_private.public_restore_wave_projection",
  "early_bird_private.public_snapshot",
  "early_bird_private.public_source_data",
  "early_bird_private.public_source_valid",
  "early_bird_private.public_sync_sales_terminal",
  "early_bird_private.public_sync_sales_terminal_trigger",
  "early_bird_private.public_time",
  "early_bird_private.public_wave_application",
  "early_bird_private.standard_admit_send",
  "early_bird_private.standard_send_snapshot",
  "early_bird_publication_scan",
  "early_bird_publication_worker",
  "early_bird_read_verified_refund",
  "early_bird_receipt_authorized",
  "early_bird_receipt_contact_guard",
  "early_bird_receipt_erase",
  "early_bird_record_full_refund",
  "early_bird_record_refund_reconciliation",
  "early_bird_record_success",
  "early_bird_reflow_after_legacy_refund",
  "early_bird_refresh_projection",
  "early_bird_refund_binding_registry_erasure",
  "early_bird_refund_binding_registry_guard",
  "early_bird_replace_dispatched",
  "early_bird_success_immutable",
  "early_bird_touch_coverage_epoch",
  "early_bird_wave_active",
  "early_bird_wave_retention_expire",
  "early_bird_wave_retention_list",
  "early_bird_worker_review_list",
  "early_bird_worker_review_resolve",
  "enforce_admin_ledger_provenance",
  "enforce_admin_package_provenance",
  "enforce_client_coupon_purchase",
  "enforce_client_paid_settlement",
  "enforce_expert_application_identity_immutable",
  "enforce_expert_application_promo_owner",
  "enforce_expert_campaign_order_source",
  "enforce_expert_campaign_quote_source",
  "enforce_expert_card_draft_identity",
  "enforce_expert_card_immutable",
  "enforce_expert_card_main_acceptance",
  "enforce_expert_card_main_order",
  "enforce_expert_card_promo_confirmation_source",
  "enforce_expert_card_review_source",
  "enforce_expert_main_activation_admission",
  "enforce_expert_offer_manager_fact",
  "enforce_expert_offer_schedule_source",
  "enforce_expert_offer_subject_cleanup",
  "enforce_expert_offer_v2_source",
  "enforce_expert_promo_immutable",
  "enforce_expert_promo_qualification",
  "enforce_expert_promo_referral_source",
  "enforce_expert_published_card_source",
  "enforce_expert_referral_admin_approval_global_unique",
  "enforce_expert_residency_calendar_pause",
  "enforce_expert_verification_decision_source",
  "enforce_expert_verification_immutable",
  "enforce_human_escalation_transition",
  "erase_expert_offer_delivery_state",
  "erase_expert_sales_subject",
  "erase_resident_verification_subject",
  "expert_campaign_current_profile_valid",
  "expert_card_activation_gate_before_safety",
  "expert_card_activation_gate_valid",
  "expert_card_current_messaging_authority",
  "expert_card_delivery_receipt_valid",
  "expert_card_manager_authority_valid",
  "expert_card_proof_digest",
  "expert_card_public_payload_valid",
  "expert_card_tag_selection_guard",
  "expert_first_settlement_guard_change",
  "expert_jsonb_has_exact_keys",
  "expert_provider_reversal_result_guard",
  "expert_referral_maturities_append_only_terminal",
  "expert_referral_maturities_no_delete",
  "expert_referral_validate_ledger_allocation_total",
  "expert_residency_current_coverage",
  "expert_residency_default_provider_deadline",
  "expert_reward_grant_require_eligible_settlement",
  "expert_sales_attempt_source",
  "expert_sales_base_source",
  "expert_sales_bridge_source",
  "expert_sales_choice_source",
  "expert_sales_form_valid",
  "expert_sales_invoice_source",
  "expert_sales_operator_recovery_source",
  "expert_sales_paid_lock_source",
  "expert_sales_privacy_cleanup",
  "expert_sales_privacy_guard",
  "expert_sales_provider_request_guard",
  "expert_sales_quote_source",
  "expert_sales_receipt_authority",
  "expert_sales_selection_source",
  "fg_accrue_lead_manager",
  "fg_annul_overdue",
  "fg_archive_sales_managers",
  "fg_assign_quota",
  "fg_begin_dispatch",
  "fg_bind_checkout_payer",
  "fg_bind_provider_payment",
  "fg_bonus_expiry",
  "fg_campaign_reminders",
  "fg_close_enrollment",
  "fg_decide_payout",
  "fg_decline_offer",
  "fg_enter_offer",
  "fg_enter_offer_by_code",
  "fg_first_enrollment_deadline",
  "fg_has_bonus_term",
  "fg_has_interview_access",
  "fg_installments_current",
  "fg_offer_open",
  "fg_offer_source",
  "fg_organic_offer_recipients",
  "fg_payment_retains_value",
  "fg_prepare_manager_payout",
  "fg_queue_installment_reminders",
  "fg_queue_sale_notice",
  "fg_queue_second_receipt",
  "fg_quota_cancel_observed",
  "fg_quota_refund_observed",
  "fg_record_provider_capture",
  "fg_record_provider_refund",
  "fg_register_sales_manager",
  "fg_register_sales_manager_short",
  "fg_release_refunded_quota",
  "fg_reminder_stage",
  "fg_request_onboarding",
  "fg_reserve_payment",
  "fg_reserve_payment_terms",
  "fg_reserve_quota_payment",
  "fg_reset_quota_on_cancel",
  "fg_run_daily_payouts",
  "fg_sale_notice_eligible",
  "fg_second_deadline",
  "fg_set_campaign_quotas",
  "fg_set_coupon_expiry",
  "fg_set_expert_reward_expiry",
  "fg_set_quota",
  "hashtags_synonyms_valid",
  "lm_accrue",
  "lm_attribute",
  "lm_consent",
  "lm_decide_contract",
  "lm_decide_payout",
  "lm_erase",
  "lm_help",
  "lm_identity_added",
  "lm_mark_paid",
  "lm_notify_commission",
  "lm_partner_role_changed",
  "lm_profile",
  "lm_reconcile_commissions",
  "lm_record_commission_refund",
  "lm_registration_added",
  "lm_request_payout",
  "lm_settlement_processed",
  "lm_store_refund_time",
  "lm_submit_contract",
  "lm_sync_role",
  "lm_upload_scan",
  "lm_wave_settlement_processed",
  "lock_and_reject_selarti_budget_policy_overlap",
  "lock_partner_policy_window",
  "owner_test_pricing_grant_guard",
  "payer_receipt_redaction_due",
  "planerka_availability_mapping_invalidate",
  "planerka_operation_guard",
  "planerka_privacy_completion",
  "planerka_reservation_transition",
  "protect_expert_campaign_order_snapshot",
  "protect_expert_card_financial_binding",
  "protect_expert_offer_schedule",
  "protect_expert_residency_renewal_attempt",
  "protect_expert_residency_renewal_bill",
  "protect_payer_receipt_binding",
  "protect_payer_receipt_contact",
  "protect_resident_object_key",
  "public_expert_gateway_claim",
  "reject_append_only_change",
  "reject_expert_referral_admin_result_mutation",
  "reject_partner_commerce_mutation",
  "reject_selarti_budget_policy_mutation",
  "reject_test_expert_immutable_mutation",
  "resident_apply_schedule",
  "resident_approved_services",
  "resident_card_correction_guard",
  "resident_card_effective_fields",
  "resident_card_media_erasure",
  "resident_card_proposal_change_guard",
  "resident_card_review_safety_guard",
  "resident_card_version_source",
  "resident_financial_attempt_source",
  "resident_initial_schedule_guard",
  "resident_lifecycle_source_guard",
  "resident_materialize_approved_services",
  "resident_native_admission",
  "resident_native_confirmation_source",
  "resident_native_logistics_capture",
  "resident_native_logistics_guard",
  "resident_native_obligation",
  "resident_native_reservation_identity_guard",
  "resident_native_slot_source",
  "resident_native_slot_times_guard",
  "resident_native_slot_valid",
  "resident_private_erasure_completion",
  "resident_reapply_deadline",
  "resident_reapply_eligible",
  "resident_review_event_source",
  "resident_review_recovery_source",
  "resident_rich_digest",
  "resident_rich_draft_guard",
  "resident_rich_https",
  "resident_rich_profile_valid",
  "resident_rich_review_version",
  "resident_rich_write_safety",
  "resident_safety_activation_guard",
  "resident_safety_assess",
  "resident_safety_compile",
  "resident_safety_matches",
  "resident_safety_matches_normalized",
  "resident_safety_normalize",
  "resident_safety_policy_guard",
  "resident_safety_publication_apply",
  "resident_safety_publication_authorize",
  "resident_safety_publish",
  "resident_safety_subject_guard",
  "resident_schedule_preview_guard",
  "resident_schedule_version_source",
  "resident_selected_tags",
  "resident_service_mapping_source",
  "resident_service_version_source",
  "resident_slot_fresh",
  "resident_tag_aggregate_guard",
  "resident_tag_before_write",
  "resident_tag_cache_valid",
  "resident_tag_decision_guard",
  "resident_tag_identity",
  "resident_tag_labels_valid",
  "resident_tag_nonselection_content",
  "resident_tag_normalize",
  "resident_tag_obsolete",
  "resident_tag_repair_allowed",
  "resident_tag_selection_items",
  "resident_tag_unselected_safe",
  "resident_terminal_decision_guard",
  "resident_verification_consent_cleanup",
  "resident_verification_draft_v2_valid",
  "resident_verification_draft_valid",
  "resident_verification_followup_valid",
  "resident_verification_price_allowed",
  "resident_verification_price_guard",
  "resident_verification_social_projection",
  "resident_verification_stage_projection",
  "resident_verification_version_valid",
  "resident_verification_write_guard",
  "resident_version_schedule_source",
  "resident_waitlist_join_immutable",
  "resident_work_delivery_consistent",
  "retain_resident_private_deletion",
  "validate_and_consume_selarti_budget_approval",
  "validate_test_expert_campaign_prompt",
  "validate_test_expert_campaign_transition",
  "validate_test_expert_initial_status",
  "validate_test_expert_prompt_transition",
] as const;

const HAND_SQL_TRIGGERS = [
  "admin_case_actions_append_only",
  "audit_events_append_only",
  "booking_handoff_revocation_receipts_append_only",
  "booking_notification_attempt_delivery_state",
  "booking_notification_attempt_immutable",
  "booking_notification_context_immutable",
  "booking_notification_delivery_attempt_state",
  "booking_notification_delivery_immutable",
  "booking_notification_fact_delivery_state",
  "booking_notification_fact_immutable",
  "booking_reschedule_facts_immutable_guard",
  "client_booking_privacy_completion_guard",
  "client_commercial_policy_assignments_no_delete",
  "client_commercial_policy_assignments_no_update",
  "client_coupon_grants_immutable",
  "client_coupon_grants_purchase",
  "client_paid_bindings_immutable",
  "client_paid_orders_immutable",
  "client_paid_settlements_immutable",
  "client_paid_settlements_integrity",
  "client_referral_attributions_immutable",
  "consent_document_versions_append_only",
  "consents_append_only",
  "delivery_attempts_append_only",
  "early_bird_admission_immutable",
  "early_bird_admission_source",
  "early_bird_candidate_observation_immutable",
  "early_bird_choice_erasure",
  "early_bird_choice_guard",
  "early_bird_composite_block_choice",
  "early_bird_composite_block_invoice",
  "early_bird_composite_block_wave_choice",
  "early_bird_composite_intent_guard",
  "early_bird_composite_refund_global_binding",
  "early_bird_composite_request_guard",
  "early_bird_coverage_revision_immutable",
  "early_bird_deferred_block_composite",
  "early_bird_deferred_block_legacy_invoice",
  "early_bird_deferred_block_legacy_paid",
  "early_bird_deferred_choice_lock",
  "early_bird_deferred_erase_contacts",
  "early_bird_deferred_receipt_guard",
  "early_bird_deferred_refund_binding_immutable",
  "early_bird_deferred_refund_blocks_invoice",
  "early_bird_deferred_refund_fact_immutable",
  "early_bird_deferred_refund_global_binding",
  "early_bird_deferred_refund_reconciliation_immutable",
  "early_bird_deferred_refund_resolution_immutable",
  "early_bird_deferred_request_guard",
  "early_bird_final_call_admission",
  "early_bird_final_call_erasure",
  "early_bird_final_call_guard",
  "early_bird_final_call_late_evidence",
  "early_bird_final_call_wave_policy",
  "early_bird_form_bridge_guard",
  "early_bird_form_enrollment_guard",
  "early_bird_full_refund_immutable",
  "early_bird_intent_tombstones_immutable",
  "early_bird_launch_config_immutable",
  "early_bird_launch_kit_erasure",
  "early_bird_message_dispatch_claim_guard",
  "early_bird_message_dispatch_consumption_guard",
  "early_bird_message_replacement_erasure",
  "early_bird_message_replacement_guard",
  "early_bird_positive_snapshot_erasure",
  "early_bird_positive_snapshot_guard",
  "early_bird_receipt_contact_guard",
  "early_bird_receipt_erase",
  "early_bird_refund_binding_registry_erasure",
  "early_bird_refund_reconciliation_immutable",
  "early_bird_refund_registry_immutable",
  "early_bird_success_immutable",
  "early_bird_unknown_recovery_immutable",
  "early_bird_verified_refund_binding_immutable",
  "expert_application_confirmation_owner",
  "expert_application_material_owner",
  "expert_application_proof_owner",
  "expert_campaign_anchors_append_only",
  "expert_campaign_order_snapshot_immutable",
  "expert_campaign_order_source",
  "expert_campaign_quote_source",
  "expert_campaign_quotes_append_only",
  "expert_card_consent_document_epoch",
  "expert_card_draft_identity",
  "expert_card_entries_immutable",
  "expert_card_handoffs_immutable",
  "expert_card_main_acceptance_immutable",
  "expert_card_main_acceptance_source",
  "expert_card_main_order_immutable",
  "expert_card_main_order_source",
  "expert_card_material_templates_immutable",
  "expert_card_promo_confirmation_source",
  "expert_card_promoconfirm_immutable",
  "expert_card_proofs_immutable",
  "expert_card_requests_immutable",
  "expert_card_requests_no_delete",
  "expert_card_review_source",
  "expert_card_reviews_immutable",
  "expert_card_staff_actions_immutable",
  "expert_card_tag_selection_guard",
  "expert_first_settlement_guard",
  "expert_ledger_allocations_exact_total",
  "expert_main_activation_admission_source",
  "expert_main_activation_admissions_append_only",
  "expert_offer_application_erasure",
  "expert_offer_consent_revocation",
  "expert_offer_identity_revocation",
  "expert_offer_profile_verification_source",
  "expert_offer_profiles_append_only",
  "expert_offer_schedule_source",
  "expert_offer_schedules_append_only",
  "expert_offer_user_deactivation",
  "expert_offer_v2_source",
  "expert_offer_verifications_append_only",
  "expert_onboarding_application_identity_immutable",
  "expert_onboarding_invoices_immutable",
  "expert_onboarding_invoices_no_delete",
  "expert_onboarding_operations_immutable",
  "expert_onboarding_operations_no_delete",
  "expert_onboarding_payment_facts_immutable",
  "expert_orders_provider_deadline_default",
  "expert_promo_codes_immutable",
  "expert_promo_qualification_immutable",
  "expert_promo_qualification_source",
  "expert_promo_referral_source",
  "expert_promo_registrations_immutable",
  "expert_promo_requests_immutable",
  "expert_provider_reversal_result_guard",
  "expert_published_card_source",
  "expert_receipt_contacts_append_only",
  "expert_referral_admin_approval_global_unique",
  "expert_referral_admin_results_immutable",
  "expert_referral_admin_results_truncate_immutable",
  "expert_referral_append_only",
  "expert_referral_maturities_delete_guard",
  "expert_referral_maturities_terminal_guard",
  "expert_residency_calendar_pause_access",
  "expert_residency_calendar_pause_publication",
  "expert_residency_renewal_attempt_source",
  "expert_residency_renewal_bill_source",
  "expert_reward_grants_eligible_settlement",
  "expert_sales_attempt_immutable",
  "expert_sales_attempt_source",
  "expert_sales_base_immutable",
  "expert_sales_base_source",
  "expert_sales_bridge_immutable",
  "expert_sales_bridge_source",
  "expert_sales_choice_immutable",
  "expert_sales_choice_source",
  "expert_sales_consent_erasure",
  "expert_sales_form_erasure",
  "expert_sales_identity_erasure",
  "expert_sales_identity_revocation",
  "expert_sales_invoice_source",
  "expert_sales_observation_immutable",
  "expert_sales_operator_recovery_immutable",
  "expert_sales_operator_recovery_source",
  "expert_sales_paid_lock_immutable",
  "expert_sales_paid_lock_source",
  "expert_sales_provider_request_guard",
  "expert_sales_provider_request_no_delete",
  "expert_sales_quote_source",
  "expert_sales_recovery_immutable",
  "expert_sales_selection_immutable",
  "expert_sales_selection_source",
  "expert_sales_user_erasure",
  "expert_space_tariff_approval_source",
  "expert_space_tariff_approvals_append_only",
  "expert_verification_decisions_immutable",
  "expert_verification_decisions_no_delete",
  "expert_verification_decisions_source",
  "fg_coupon_term",
  "fg_expert_reward_term",
  "fg_lead_manager_on_capture",
  "fg_quota_cancel_observed",
  "fg_quota_refund_observed",
  "fg_reset_quota_on_cancel",
  "fg_sale_notice_on_capture",
  "fg_second_receipt_on_capture",
  "human_escalations_append_only",
  "human_escalations_transition_integrity",
  "lm_deferred_settlement_processed",
  "lm_identity_added",
  "lm_notify_commission",
  "lm_partner_role_changed",
  "lm_refund_on_accrual",
  "lm_refund_on_deferred",
  "lm_refund_on_residency",
  "lm_refund_on_verified_time",
  "lm_refund_on_wave",
  "lm_registration_added",
  "lm_settlement_processed",
  "lm_wave_settlement_processed",
  "message_ledger_admin_provenance",
  "message_ledger_entries_append_only",
  "message_packages_append_only",
  "message_packages_legacy_marker_migration_only",
  "owner_test_pricing_grant_guard",
  "partner_shadow_quotes_immutable",
  "partner_tariff_policy_versions_immutable",
  "partner_tariff_policy_versions_no_overlap",
  "payer_receipt_binding_guard",
  "payer_receipt_contact_guard",
  "planerka_availability_mapping_invalidation",
  "planerka_operation_identity_guard",
  "planerka_privacy_completion_guard",
  "planerka_reservation_transition_guard",
  "prompt_versions_append_only",
  "public_contact_cleanup",
  "public_credit_state_guard",
  "public_expert_observations_immutable",
  "public_expert_request_guard",
  "public_expert_resolutions_immutable",
  "public_inbox_fact_guard",
  "public_main_state_guard",
  "public_onboarding_fact_guard",
  "public_onboarding_state_guard",
  "public_provider_identity_guard",
  "public_provider_identity_immutable",
  "public_sales_terminal_projection",
  "reconciliation_mismatches_append_only",
  "resident_approved_services",
  "resident_card_correction_source",
  "resident_card_corrections_immutable",
  "resident_card_media_erase",
  "resident_card_proposal_immutable",
  "resident_card_proposal_source",
  "resident_card_review_safety",
  "resident_card_version_immutable",
  "resident_card_version_source",
  "resident_financial_attempt_source",
  "resident_initial_schedule_guard",
  "resident_lifecycle_case_guard",
  "resident_lifecycle_subject_guard",
  "resident_message_templates_immutable",
  "resident_native_confirmation_immutable",
  "resident_native_confirmation_source",
  "resident_native_logistics_capture",
  "resident_native_logistics_guard",
  "resident_native_reservation_identity_guard",
  "resident_native_slot_source",
  "resident_native_slot_times_guard",
  "resident_object_key_immutable",
  "resident_private_erasure_completion_guard",
  "resident_private_objects_erase",
  "resident_review_event_source",
  "resident_review_events_immutable",
  "resident_review_previews_immutable",
  "resident_review_recoveries_immutable",
  "resident_review_recovery_source",
  "resident_rich_draft_source",
  "resident_rich_review_version",
  "resident_rich_write_safety",
  "resident_safety_active_valid",
  "resident_safety_log_subject",
  "resident_safety_outcome_subject",
  "resident_safety_outcomes_immutable",
  "resident_safety_policy_immutable",
  "resident_safety_publication_apply",
  "resident_safety_publication_authorize",
  "resident_safety_publication_immutable",
  "resident_safety_rules_immutable",
  "resident_schedule_preview_guard",
  "resident_schedule_version_immutable",
  "resident_schedule_version_source",
  "resident_service_mapping_source",
  "resident_service_version_immutable",
  "resident_service_version_source",
  "resident_tag_aggregate_draft",
  "resident_tag_aggregate_selection",
  "resident_tag_aggregate_status",
  "resident_tag_before_write",
  "resident_tag_decision_source",
  "resident_terminal_decision_guard",
  "resident_verification_anchor_guard",
  "resident_verification_consent_cleanup",
  "resident_verification_quote_guard",
  "resident_verification_stage_projection",
  "resident_verification_write_guard",
  "resident_version_schedule_source",
  "resident_waitlist_join_guard",
  "resident_work_attempt_delivery_guard",
  "resident_work_attempt_guard",
  "resident_work_notice_delivery_guard",
  "resident_work_notice_guard",
  "safety_incidents_append_only",
  "security_logs_immutable",
  "selarti_budget_policy_approval",
  "selarti_budget_policy_immutable",
  "selarti_budget_policy_no_overlap",
  "test_expert_audit_immutable",
  "test_expert_campaign_initial_status",
  "test_expert_campaign_prompt_authority",
  "test_expert_campaign_transition",
  "test_expert_campaign_transition_audit",
  "test_expert_deterministic_immutable",
  "test_expert_lifecycle_audit_immutable",
  "test_expert_prompt_initial_status",
  "test_expert_prompt_transition",
  "test_expert_prompt_transition_audit",
] as const;

const HAND_SQL_VIEWS = [
  "early_bird_admission_candidates",
  "early_bird_deferred_effective_coverages",
  "early_bird_deferred_onboarded",
  "early_bird_effective_coverages",
  "focus_group_outstanding_commissions",
  "focus_group_pending_installments",
  "focus_group_sales_commissions",
  "hashtags_taxonomy",
  "lm_commission_positions",
  "lm_verified_commission_sources",
  "package_balances",
  "resident_sales_application",
  "resident_workspace_access",
] as const;

const HAND_SQL_EXTENSIONS = ["btree_gist", "pgcrypto"] as const;

describe("migration history integrity", () => {
  const journal = JSON.parse(readFileSync(`${META}/_journal.json`, "utf8")) as {
    entries: JournalEntry[];
  };
  const sqlNames = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => name.slice(0, -4))
    .sort();

  it("keeps journal entries contiguous and ordered", () => {
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_entry, position) => position),
    );
    expect(
      journal.entries.filter(
        (entry) => entry.version !== journal.entries[0]?.version,
      ).length,
    ).toBe(0);
  });

  it("keeps migration timestamps strictly increasing for incremental Drizzle upgrades", () => {
    for (let i = 0; i < journal.entries.length; i++) {
      expect(Number.isSafeInteger(journal.entries[i]!.when)).toBe(true);
      if (i > 0)
        expect(journal.entries[i]!.when).toBeGreaterThan(
          journal.entries[i - 1]!.when,
        );
    }
  });

  it("keeps every journal entry and migration file paired", () => {
    const tags = journal.entries.map((entry) => entry.tag).sort();
    expect(tags).toEqual(sqlNames);
    expect(
      journal.entries.filter(
        (entry) =>
          !entry.tag.startsWith(`${String(entry.idx).padStart(4, "0")}_`),
      ),
    ).toEqual([]);
  });

  it("keeps snapshot gaps inside the frozen hand-authored baseline", () => {
    const missing = journal.entries
      .filter((entry) => !existsSync(snapshotPath(entry.idx)))
      .map((entry) => entry.idx);
    // A new migration without a snapshot must never slip in silently.
    expect(
      missing.filter((idx) => !MISSING_SNAPSHOT_BASELINE.includes(idx)),
    ).toEqual([]);
    // Closing a gap is welcome - then shrink the baseline in the same change.
    expect(
      MISSING_SNAPSHOT_BASELINE.filter((idx) => !missing.includes(idx)),
    ).toEqual([]);
  });

  it("pins the newest snapshot as the drizzle-kit generate diff base", () => {
    const newest = Math.max(
      ...journal.entries
        .filter((entry) => existsSync(snapshotPath(entry.idx)))
        .map((entry) => entry.idx),
    );
    expect(newest).toBe(105);
    expect(newest).toBeLessThanOrEqual(
      Math.max(...journal.entries.map((entry) => entry.idx)),
    );
  });

  it("pins additive offer metadata to the replayed SQL and normalized snapshot", () => {
    const supplement = JSON.parse(
      readFileSync(`${MIGRATIONS}/state/0056_offer_sql_objects.json`, "utf8"),
    ) as {
      serverVersionNum: number;
      sourceMigrationSha256: string;
      parentSnapshotSha256: string;
      normalizedSnapshotSha256: string;
      functions: { name: string }[];
    };
    const digest = (path: string) =>
      createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(supplement.serverVersionNum).toBe(170005);
    expect(supplement.sourceMigrationSha256).toBe(
      digest(`${MIGRATIONS}/0056_residency_offer_corrections.sql`),
    );
    expect(supplement.parentSnapshotSha256).toBe(digest(snapshotPath(55)));
    expect(supplement.normalizedSnapshotSha256).toBe(digest(snapshotPath(56)));
    expect(supplement.functions.map((row) => row.name)).toContain(
      "expert_campaign_current_profile_valid",
    );
  });

  it("pins bigint defaults that break drizzle-kit generate", () => {
    const found: string[] = [];
    for (const name of readdirSync("packages/db/src/schema")) {
      if (!name.endsWith(".ts")) {
        continue;
      }
      const path = `packages/db/src/schema/${name}`;
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(
        /bigint\(\s*"([^"]+)"[\s\S]{0,160}?\.default\(\s*(?:0|[1-9][0-9]*)n\s*\)/g,
      )) {
        found.push(`${path}:${match[1]}`);
      }
    }
    expect(found.sort()).toEqual(BIGINT_LITERAL_DEFAULTS_BASELINE);
  });

  it("keeps the hand-authored migration policy documented", () => {
    const contract = readFileSync("AGENTS.md", "utf8");
    expect(contract).toContain("## Migration history is hand-authored");
    expect(contract).toContain("drizzle-kit generate");
    expect(contract).toContain("0021");
    expect(contract).toContain("Everything's fine");
  });
  it("collects bare and double-quoted trigger names, including constraint triggers", () => {
    expect(
      collectTriggerNames(`
        CREATE TRIGGER bare_one BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();
        CREATE TRIGGER "quoted_two" BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();
        create constraint trigger "quoted_constraint" after insert on t
          deferrable initially deferred for each row execute function f();
        CREATE OR REPLACE TRIGGER "replaced_four" AFTER DELETE ON t FOR EACH ROW EXECUTE FUNCTION f();
      `),
    ).toEqual(["bare_one", "quoted_two", "quoted_constraint", "replaced_four"]);
  });
  it("fails the trigger pin when a quoted trigger is not listed", () => {
    const tree = `CREATE TRIGGER "unlisted_quoted_trigger" BEFORE UPDATE ON t
      FOR EACH ROW EXECUTE FUNCTION f();`;
    const unlisted = collectTriggerNames(tree).filter(
      (name) => !(HAND_SQL_TRIGGERS as readonly string[]).includes(name),
    );
    expect(unlisted).toEqual(["unlisted_quoted_trigger"]);
  });
  it("pins the SQL objects that drizzle-kit cannot reproduce", () => {
    const sources = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => readFileSync(`${MIGRATIONS}/${name}`, "utf8"))
      .join("\n");
    const collect = (
      pattern: RegExp,
      normalize: (name: string) => string = (name) => name,
    ): string[] =>
      [
        ...new Set(
          [...sources.matchAll(pattern)]
            .map((match) => match[1])
            .filter((name): name is string => name !== undefined)
            .map(normalize),
        ),
      ].sort();

    expect(
      collect(
        /create\s+(?:or replace\s+)?function\s+([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?)/gi,
        (name) => name.replace(/^public\./u, ""),
      ),
    ).toEqual([...HAND_SQL_FUNCTIONS]);
    expect(collect(TRIGGER_NAME_PATTERN)).toEqual([...HAND_SQL_TRIGGERS]);
    expect(collect(/create\s+(?:or replace\s+)?view\s+([a-z_.]+)/gi)).toEqual([
      ...HAND_SQL_VIEWS,
    ]);
    expect(
      collect(/create\s+extension\s+(?:if not exists\s+)?([a-z_]+)/gi),
    ).toEqual([...HAND_SQL_EXTENSIONS]);
  });
  it("keeps declared tables and migrated tables identical", () => {
    const schemaFiles = readdirSync(SCHEMA_DIR).filter((name) =>
      name.endsWith(".ts"),
    );
    const declared = new Set<string>();
    for (const name of schemaFiles) {
      const source = readFileSync(`${SCHEMA_DIR}/${name}`, "utf8");
      for (const match of source.matchAll(/pgTable\(\s*"([a-z0-9_]+)"/g)) {
        declared.add(match[1] as string);
      }
      for (const match of source.matchAll(
        /pgTable\(\s*\{\s*schema:\s*"[a-z_]+",\s*name:\s*"([a-z0-9_]+)"/g,
      )) {
        declared.add(match[1] as string);
      }
    }

    const migrated = new Set<string>();
    for (const name of readdirSync(MIGRATIONS).filter((file) =>
      file.endsWith(".sql"),
    )) {
      const source = readFileSync(`${MIGRATIONS}/${name}`, "utf8");
      for (const match of source.matchAll(
        /create\s+table(?:\s+if\s+not\s+exists)?\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(/gi,
      )) {
        migrated.add(match[1] as string);
      }
    }

    const onlyDeclared = [...declared].filter((table) => !migrated.has(table));
    const onlyMigrated = [...migrated].filter((table) => !declared.has(table));
    expect(
      { tables: declared.size, onlyDeclared, onlyMigrated },
      "every pgTable must be created by a migration and every migrated table must be declared",
    ).toEqual({ tables: migrated.size, onlyDeclared: [], onlyMigrated: [] });
    // Migration 0102 adds private contracts for registered sales managers.
    expect(declared.size).toBe(311);
  });
});

it("binds the two nullable reminder receipt columns to migration 0092 and its PostgreSQL catalogue", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const hash = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");

  const entry = read("meta/_journal.json").entries[92];
  expect(entry).toMatchObject({
    idx: 92,
    tag: "0092_expert_promo_reminder_receipt",
    breakpoints: true,
  });
  const snapshot = read("meta/0092_snapshot.json");
  const manifest = read("state/0092_manifest.json");
  expect(snapshot.prevId).toBe(read("meta/0091_snapshot.json").id);
  const priorSnapshots = readdirSync(`${MIGRATIONS}/meta`).filter(
    (name) =>
      /^\d{4}_snapshot\.json$/u.test(name) && name < "0092_snapshot.json",
  );
  expect(
    priorSnapshots.some((name) => read(`meta/${name}`).id === snapshot.id),
  ).toBe(false);
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0091_manifest.json").migrations,
  );
  expect(manifest.migrations[92]).toEqual({
    idx: 92,
    tag: entry.tag,
    sha256: hash(`${entry.tag}.sql`),
  });
  expect(manifest.snapshotSha256).toBe(hash("meta/0092_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(hash("state/0092_sql_objects.json"));
  expect(manifest.databaseVersion).toBe("170005");
  const table = snapshot.tables["public.expert_promo_funnel_state"];
  expect(table.columns.message6_confirmed_at).toMatchObject({
    type: "timestamp with time zone",
    notNull: false,
  });
  expect(table.columns.message6_message_id).toMatchObject({
    type: "text",
    notNull: false,
  });
  const receipt = read("state/0092_sql_objects.json").constraints.find(
    (check: { name: string }) => check.name === "expert_promo_message6_receipt",
  );
  expect(receipt).toMatchObject({
    table_name: "expert_promo_funnel_state",
    kind: "c",
    validated: true,
  });
  expect(table.checkConstraints.expert_promo_message6_receipt.value).toBe(
    receipt.expression,
  );
});
it("binds the LM catalogue and verified settlement sources to the 0093 migration", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const manifest = read("state/0093_manifest.json");
  const snapshot = read("meta/0093_snapshot.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0092_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 93,
    tag: "0093_lead_manager",
    sha256: sha("0093_lead_manager.sql"),
  });
  expect(manifest.databaseVersion).toBe("170005");
  expect(manifest.snapshotSha256).toBe(sha("meta/0093_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0093_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0092_snapshot.json").id);
  const ledger = snapshot.tables["public.lm_commissions_log"];
  for (const column of [
    "first_settlement_id",
    "wave_intent_id",
    "deferred_invoice_id",
  ]) {
    expect(ledger.columns[column]).toMatchObject({
      type: "uuid",
      notNull: false,
    });
    expect(
      ledger.uniqueConstraints[`lm_commissions_log_${column}_key`].columns,
    ).toEqual([column]);
  }
  expect(ledger.checkConstraints.lm_commissions_log_check.value).toBe(
    "num_nonnulls(first_settlement_id, wave_intent_id, deferred_invoice_id) = 1",
  );
});

it("binds the accrual notification trigger and its unique outbox key to migration 0094", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const manifest = read("state/0094_manifest.json");
  const snap = read("meta/0094_snapshot.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0093_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 94,
    tag: "0094_lead_manager_accrual_notice",
    sha256: sha("0094_lead_manager_accrual_notice.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0094_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0094_sql_objects.json"));
  expect(snap.prevId).toBe(read("meta/0093_snapshot.json").id);
  expect(
    snap.tables["public.lm_events"].indexes.lm_event_one_accrual_notice
      .isUnique,
  ).toBe(true);
  expect(read("state/0094_sql_objects.json").triggers).toContainEqual(
    expect.objectContaining({ name: "lm_notify_commission" }),
  );
});

it("binds the commission hold and provider clock to the full 0097 replay", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const manifest = read("state/0097_manifest.json");
  const snapshot = read("meta/0097_snapshot.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0096_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 97,
    tag: "0097_lead_manager_commission_hold",
    sha256: sha("0097_lead_manager_commission_hold.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0097_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0097_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0096_snapshot.json").id);
  expect(
    snapshot.tables["public.lm_commissions_log"].uniqueConstraints
      .lm_commissions_log_resident_user_id_key.columns,
  ).toEqual(["resident_user_id"]);
  expect(
    snapshot.tables["public.lm_provider_refund_times"].columns
      .provider_refund_id.primaryKey,
  ).toBe(true);
});

it("binds the focus group catalogue to its SQL and preceding snapshot", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const snapshot = read("meta/0098_snapshot.json");
  const manifest = read("state/0098_manifest.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0097_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 98,
    tag: "0098_focus_group_sales_manager",
    sha256: sha("0098_focus_group_sales_manager.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0098_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0098_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0097_snapshot.json").id);
  expect(
    snapshot.tables["public.focus_group_sale_notices"].columns.intent_id
      .primaryKey,
  ).toBe(true);
});

it("binds the focus group consultation catalogue to its SQL and preceding snapshot", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const snapshot = read("meta/0099_snapshot.json");
  const manifest = read("state/0099_manifest.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0098_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 99,
    tag: "0099_focus_group_consultations",
    sha256: sha("0099_focus_group_consultations.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0099_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0099_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0098_snapshot.json").id);
  expect(
    snapshot.tables["public.focus_group_consultations"].columns.member_id
      .primaryKey,
  ).toBe(true);
  expect(
    snapshot.tables["public.focus_group_organic_offers"].compositePrimaryKeys
      .focus_group_organic_offers_pkey.columns,
  ).toEqual(["bot_key", "user_id"]);
});

it("binds the focus-group benefit terms to the preceding catalogue and the payer index", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const snapshot = read("meta/0100_snapshot.json");
  const manifest = read("state/0100_manifest.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0099_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 100,
    tag: "0100_focus_group_benefit_terms",
    sha256: sha("0100_focus_group_benefit_terms.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0100_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0100_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0099_snapshot.json").id);
  const index =
    snapshot.tables["public.focus_group_payment_intents"].indexes
      .fg_bonus_paid_payer_idx;
  expect(
    index.columns.map((column: { expression: string }) => column.expression),
  ).toEqual(["payer_user_id", "captured_at"]);
  expect(index.where).toContain("captured_at <= expires_at");
  for (const [table, constraint] of [
    ["client_coupon_grants", "client_coupon_grants_expiry"],
    ["expert_referral_reward_grants", "expert_reward_grant_expiry_exact"],
  ] as const) {
    expect(
      snapshot.tables[`public.${table}`].checkConstraints[constraint].value,
    ).toContain("fg_bonus_expiry");
  }
});

it("binds the focus-group quota catalogue to the benefits snapshot and the replayed SQL", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const snapshot = read("meta/0101_snapshot.json");
  const manifest = read("state/0101_manifest.json");
  expect(manifest.migrations.slice(0, -1)).toEqual(
    read("state/0100_manifest.json").migrations,
  );
  expect(manifest.migrations.at(-1)).toEqual({
    idx: 101,
    tag: "0101_focus_group_category_quota",
    sha256: sha("0101_focus_group_category_quota.sql"),
  });
  expect(manifest.snapshotSha256).toBe(sha("meta/0101_snapshot.json"));
  expect(manifest.sqlObjectsSha256).toBe(sha("state/0101_sql_objects.json"));
  expect(snapshot.prevId).toBe(read("meta/0100_snapshot.json").id);
  expect(
    snapshot.tables["public.focus_group_quota_assignments"].columns.member_id
      .primaryKey,
  ).toBe(true);
  expect(
    snapshot.tables["public.focus_group_quota_categories"].compositePrimaryKeys
      .focus_group_quota_categories_pkey.columns,
  ).toEqual(["bot_key", "category"]);
});

it("binds the private manager contracts and installment receipt schema to the full migration history", () => {
  const load = (path: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/${path}`, "utf8"));
  const sha = (path: string) =>
    createHash("sha256")
      .update(readFileSync(`${MIGRATIONS}/${path}`))
      .digest("hex");
  const current = load("state/0102_manifest.json");
  const old = load("state/0101_manifest.json");
  const tag = "0102_focus_group_manager_contracts_and_receipts";
  expect(current.migrations).toEqual([
    ...old.migrations,
    { idx: 102, tag, sha256: sha(tag + ".sql") },
  ]);
  expect(current.snapshotSha256).toBe(sha("meta/0102_snapshot.json"));
  expect(current.sqlObjectsSha256).toBe(sha("state/0102_sql_objects.json"));
  const snapshot = load("meta/0102_snapshot.json");
  expect(snapshot.prevId).toBe(load("meta/0101_snapshot.json").id);
  expect(
    snapshot.tables["public.focus_group_manager_contracts"].columns.manager_id
      .primaryKey,
  ).toBe(true);
  expect(
    snapshot.tables["public.focus_group_payment_intents"].indexes
      .fg_second_receipt_due.where,
  ).toContain("'pending'");
});
