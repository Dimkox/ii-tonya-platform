-- The financial tables keep local observation time for their existing consumers.
-- Save the separate provider clock only from their already-authorized verified writers.
CREATE TABLE lm_provider_refund_times (
  provider_refund_id text PRIMARY KEY, source_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('wave','deferred')),
  provider_created_at timestamptz NOT NULL CHECK (isfinite(provider_created_at))
);
REVOKE ALL ON lm_provider_refund_times FROM PUBLIC;
CREATE FUNCTION lm_store_refund_time(refund text, source uuid, kind text, effective timestamptz) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.lm_provider_refund_times(provider_refund_id,source_id,source_kind,provider_created_at)
    VALUES(refund,source,kind,effective) ON CONFLICT DO NOTHING;
  IF NOT EXISTS(SELECT 1 FROM public.lm_provider_refund_times t WHERE t.provider_refund_id=refund
    AND t.source_id=source AND t.source_kind=kind AND t.provider_created_at=effective)
    THEN RAISE EXCEPTION 'lm_refund_time_conflict'; END IF;
END $$;
REVOKE ALL ON FUNCTION lm_store_refund_time(text,uuid,text,timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION early_bird_record_full_refund(target_intent uuid,target_user uuid,target_refund text,target_evidence text,target_amount bigint,target_occurred timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE original public.early_bird_composite_intents%ROWTYPE; success public.early_bird_payment_successes%ROWTYPE; prior public.early_bird_payment_full_refunds%ROWTYPE; effective_end timestamptz; first_observed timestamptz;
BEGIN
 IF target_intent IS NULL OR target_user IS NULL OR target_refund IS NULL OR target_refund !~ '^[A-Za-z0-9_-]{1,64}$' OR target_evidence IS NULL OR target_evidence !~ '^sha256:[a-f0-9]{64}$' OR target_occurred IS NULL OR NOT isfinite(target_occurred) OR target_occurred>clock_timestamp() THEN RAISE EXCEPTION 'early_bird_refund_invalid'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target_user::text,0));
 SELECT * INTO original FROM public.early_bird_composite_intents WHERE id=target_intent AND user_id=target_user FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'early_bird_refund_source'; END IF;
 SELECT * INTO success FROM public.early_bird_payment_successes WHERE intent_id=target_intent AND user_id=target_user FOR UPDATE;
 IF NOT FOUND OR target_amount IS DISTINCT FROM original.total_minor OR target_occurred<success.captured_at THEN RAISE EXCEPTION 'early_bird_refund_source'; END IF;
 IF EXISTS(SELECT 1 FROM public.early_bird_refund_reconciliation WHERE intent_id=target_intent OR provider_refund_id=target_refund) THEN RAISE EXCEPTION 'early_bird_refund_reconciliation_required'; END IF;
 SELECT * INTO prior FROM public.early_bird_payment_full_refunds WHERE intent_id=target_intent FOR UPDATE;
 IF FOUND THEN
   IF ROW(prior.user_id,prior.provider_refund_id,prior.evidence_digest,prior.amount_minor)
      IS DISTINCT FROM ROW(target_user,target_refund,target_evidence,target_amount) THEN RAISE EXCEPTION 'early_bird_refund_conflict'; END IF;
   -- A replay may use the persisted local observation or the original provider
   -- time. A legacy digest alone cannot establish a missing provider clock.
   IF EXISTS(SELECT 1 FROM public.lm_provider_refund_times t WHERE t.provider_refund_id=target_refund
      AND (t.source_id<>target_intent OR t.source_kind<>'wave'
           OR target_occurred NOT IN (t.provider_created_at,prior.occurred_at)))
      THEN RAISE EXCEPTION 'lm_refund_time_conflict'; END IF;
   RETURN;
 END IF;
 PERFORM public.lm_store_refund_time(target_refund,target_intent,'wave',target_occurred);
 first_observed:=clock_timestamp();
 IF first_observed < success.captured_at THEN RAISE EXCEPTION 'early_bird_refund_source'; END IF;
 SELECT ends_at INTO effective_end FROM public.early_bird_effective_coverages WHERE intent_id=target_intent;
 PERFORM public.early_bird_touch_coverage_epoch(target_user);
 INSERT INTO public.early_bird_refund_registry(provider_refund_id,intent_id,user_id,amount_minor) VALUES(target_refund,target_intent,target_user,target_amount);
 INSERT INTO public.early_bird_payment_full_refunds(intent_id,user_id,provider_refund_id,evidence_digest,amount_minor,occurred_at) VALUES(target_intent,target_user,target_refund,target_evidence,target_amount,first_observed);
 IF success.disposition='eligible' THEN UPDATE public.early_bird_composite_intents SET status='refunded' WHERE id=target_intent; END IF;
 IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.experts_published') AND attname='wave_intent_id' AND NOT attisdropped) AND to_regprocedure('public.early_bird_deactivate_refunded_projection(uuid,uuid)') IS NULL THEN RAISE EXCEPTION 'early_bird_projection_capability_incomplete'; END IF;
 IF to_regprocedure('public.early_bird_deactivate_refunded_projection(uuid,uuid)') IS NOT NULL THEN
   EXECUTE 'SELECT public.early_bird_deactivate_refunded_projection($1,$2)' USING target_user,target_intent;
 END IF;
 INSERT INTO public.early_bird_coverage_reconciliation(intent_id,user_id,order_id)
 SELECT target_intent,target_user,(to_jsonb(o)->>'id')::uuid FROM public.expert_residency_orders o JOIN public.experts e ON e.id=o.expert_id
 WHERE e.user_id=target_user AND o.status='settled' AND (to_jsonb(o)->>'residency_starts_at')::timestamptz >= effective_end;
 PERFORM public.early_bird_reflow_after_legacy_refund(target_user);
END $$;
REVOKE ALL ON FUNCTION early_bird_record_full_refund(uuid,uuid,text,text,bigint,timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION early_bird_deferred_commit_refund(target_invoice uuid,target_user uuid,target_payment text,target_refund text,target_amount bigint,target_evidence text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE i public.early_bird_deferred_invoices%ROWTYPE; old public.early_bird_deferred_refund_facts%ROWTYPE; refunded bigint; proof jsonb; effective timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(target_user::text,0));
 SELECT * INTO i FROM public.early_bird_deferred_invoices WHERE id=target_invoice AND user_id=target_user AND provider_id=target_payment AND captured_at IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'early_bird_deferred_refund_binding'; END IF;
 -- Accept the exact bytes hashed by the existing verifier. A legacy digest still
 -- settles the same refund but cannot attest its effective time on its own.
 IF left(target_evidence,1)='{' THEN
   proof:=target_evidence::jsonb;
   effective:=(proof->>'providerCreatedAt')::timestamptz;
   IF effective IS NULL OR NOT isfinite(effective) OR effective<i.captured_at OR effective>clock_timestamp()
     OR ROW(proof->>'invoiceId',proof->>'userId',proof->>'providerPaymentId',proof->>'providerRefundId',proof->>'refundAmountMinor')
        IS DISTINCT FROM ROW(target_invoice::text,target_user::text,target_payment,target_refund,target_amount::text)
     THEN RAISE EXCEPTION 'early_bird_deferred_refund_binding'; END IF;
   target_evidence:='sha256:'||encode(public.digest(convert_to(target_evidence,'UTF8'),'sha256'),'hex');
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.early_bird_deferred_verified_refund_bindings r WHERE r.invoice_id=target_invoice AND r.user_id=target_user AND r.provider_payment_id=target_payment AND r.provider_refund_id=target_refund AND r.amount_minor=target_amount AND r.evidence_digest=target_evidence) THEN RAISE EXCEPTION 'early_bird_deferred_refund_binding'; END IF;
 IF EXISTS(SELECT 1 FROM public.early_bird_deferred_refund_resolutions WHERE provider_refund_id=target_refund) THEN RAISE EXCEPTION 'early_bird_deferred_refund_canceled'; END IF;
 IF effective IS NOT NULL THEN PERFORM public.lm_store_refund_time(target_refund,target_invoice,'deferred',effective); END IF;
 SELECT * INTO old FROM public.early_bird_deferred_refund_facts WHERE provider_refund_id=target_refund FOR UPDATE;
 IF FOUND THEN
  IF old.invoice_id=target_invoice AND old.user_id=target_user AND old.amount_minor=target_amount AND old.evidence_digest=target_evidence THEN RETURN; END IF;
  RAISE EXCEPTION 'early_bird_deferred_refund_conflict';
 END IF;
 SELECT coalesce(sum(amount_minor),0) INTO refunded FROM public.early_bird_deferred_refund_facts WHERE invoice_id=target_invoice AND user_id=target_user;
 IF target_amount IS NULL OR target_amount<=0 OR refunded+target_amount>i.amount_minor THEN RAISE EXCEPTION 'early_bird_deferred_refund_amount'; END IF;
 INSERT INTO public.early_bird_refund_registry(provider_refund_id,intent_id,deferred_invoice_id,user_id,amount_minor) VALUES(target_refund,NULL,target_invoice,target_user,target_amount);
 INSERT INTO public.early_bird_deferred_refund_facts(provider_refund_id,invoice_id,user_id,amount_minor,evidence_digest) VALUES(target_refund,target_invoice,target_user,target_amount,target_evidence);
 IF target_amount<i.amount_minor THEN INSERT INTO public.early_bird_deferred_refund_reconciliation(provider_refund_id,invoice_id,user_id,amount_minor) VALUES(target_refund,target_invoice,target_user,target_amount); END IF;
END $$;
REVOKE ALL ON FUNCTION early_bird_deferred_commit_refund(uuid,uuid,text,text,bigint,text) FROM PUBLIC;
--> statement-breakpoint
-- Keep the qualifying payment clock and timely reversal on the original unique expert entry.
ALTER TABLE lm_commissions_log
  ADD COLUMN confirmed_payment_at timestamptz,
  ADD COLUMN refunded_at timestamptz,
  ADD COLUMN refund_timing_under_review boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE OR REPLACE VIEW lm_verified_commission_sources AS
SELECT s.id payment_id, s.settlement_invitee_user_id resident, 'residency'::text source_kind, e.occurred_at paid_at FROM expert_first_residency_settlements s
  JOIN expert_residency_orders o ON o.id=s.qualifying_order_id AND o.expert_id=s.expert_id
  JOIN expert_residency_payment_attempts a ON a.id=s.qualifying_payment_attempt_id AND a.order_id=o.id
    AND a.provider='yookassa' AND a.provider_request_id=o.provider_payment_id
    AND a.status IN ('settled','refunded') AND a.currency=o.currency AND a.expected_amount_minor=o.cash_minor
  JOIN expert_residency_provider_operations op ON op.order_id=o.id AND op.provider=a.provider
    AND op.provider_object_id=a.provider_request_id AND op.operation_kind='create_payment'
    AND op.environment_mode='live' AND op.amount_minor=o.cash_minor AND op.currency=o.currency
    AND op.status IN ('pending','unknown_outcome','succeeded')
  JOIN expert_residency_provider_event_inbox e ON e.order_id=o.id AND e.provider=a.provider
    AND e.payment_id=a.provider_request_id AND e.currency=o.currency AND e.amount_minor=o.cash_minor
    AND e.identity_version=1 AND e.authenticated AND e.verified_at IS NOT NULL AND e.occurred_at IS NOT NULL AND e.event_kind='settled'
    AND e.status='processed' AND e.result_code='settled'
  JOIN lm_attributions attr ON attr.resident_user_id=s.settlement_invitee_user_id
    AND attr.registered_at<=e.occurred_at AND attr.clicked_at<=o.created_at
  WHERE o.status IN ('settled','refunded') AND o.currency='RUB' AND o.cash_minor>0
    AND s.settlement_expert_active AND s.settlement_expert_verified AND s.settlement_abuse_cleared
  UNION ALL
  SELECT w.intent_id,w.user_id,'wave',w.captured_at
  FROM early_bird_payment_successes w
  JOIN early_bird_composite_intents i ON i.id=w.intent_id AND i.user_id=w.user_id
    AND i.provider_mode='live' AND i.pricing_policy='wave1_standard_v1' AND i.grant_id IS NULL
    AND i.subscription_minor>0 AND i.status IN ('settled','refunded')
  JOIN early_bird_verified_bindings b ON b.intent_id=i.id AND b.user_id=i.user_id AND b.provider_object_id=w.provider_object_id
  JOIN lm_attributions a ON a.resident_user_id=w.user_id AND a.registered_at<=w.captured_at AND a.clicked_at<=i.created_at
  WHERE w.disposition='eligible'
  UNION ALL
  SELECT d.id,d.user_id,'deferred',d.captured_at
  FROM early_bird_deferred_invoices d JOIN early_bird_deferred_accounts account
    ON account.id=d.account_id AND account.user_id=d.user_id AND account.policy_version='wave1_standard_v1' AND account.grant_id IS NULL
  JOIN early_bird_deferred_verified_bindings b ON b.invoice_id=d.id AND b.user_id=d.user_id AND b.provider_id=d.provider_id
    AND b.amount_minor=d.amount_minor AND b.evidence_digest=d.evidence_digest
  JOIN lm_attributions a ON a.resident_user_id=d.user_id AND a.registered_at<=d.captured_at AND a.clicked_at<=account.created_at
  WHERE d.stage='subscription' AND d.amount_minor=account.subscription_minor AND d.captured_at IS NOT NULL;
--> statement-breakpoint
UPDATE lm_commissions_log l SET confirmed_payment_at=s.paid_at
FROM lm_verified_commission_sources s
WHERE s.resident=l.resident_user_id AND (
  (s.source_kind='residency' AND s.payment_id=l.first_settlement_id) OR
  (s.source_kind='wave' AND s.payment_id=l.wave_intent_id) OR
  (s.source_kind='deferred' AND s.payment_id=l.deferred_invoice_id));
--> statement-breakpoint
-- Match the actual payment, never another order or a refund on a later subscription.
-- Positive deferred facts are unique by provider refund ID. The last part completes the refund.
CREATE VIEW lm_commission_positions AS
SELECT l.transaction_id,l.partner_id,l.resident_user_id,l.amount,l.payment_status,l.payout_batch_id,
  timing.paid_at+interval '720 hours' AS eligible_at,
  coalesce(l.refunded_at, CASE WHEN refund.full_at>=timing.paid_at
    AND refund.full_at<timing.paid_at+interval '720 hours' THEN refund.full_at END) AS refunded_at,
  l.refunded_at IS NULL AND coalesce(refund.uncertain,l.refund_timing_under_review) AS timing_review_required
FROM lm_commissions_log l
CROSS JOIN LATERAL (SELECT coalesce(l.confirmed_payment_at,l.date_created) AS paid_at) timing
LEFT JOIN LATERAL (
  SELECT max(e.occurred_at) AS full_at, false AS uncertain
  FROM expert_first_residency_settlements s
  JOIN expert_residency_payment_attempts a ON a.id=s.qualifying_payment_attempt_id AND a.order_id=s.qualifying_order_id
  JOIN expert_residency_provider_event_inbox e ON e.order_id=a.order_id AND e.provider=a.provider
    AND e.payment_id=a.provider_request_id AND e.currency=a.currency
  WHERE s.id=l.first_settlement_id AND s.settlement_invitee_user_id=l.resident_user_id
    AND e.identity_version=1 AND e.authenticated AND e.verified_at IS NOT NULL
    AND e.event_kind='refunded' AND e.status='processed' AND e.result_code IN ('partial_refund','terminated')
    AND e.occurred_at>=timing.paid_at
  GROUP BY a.expected_amount_minor
  HAVING sum(e.amount_minor)=a.expected_amount_minor AND bool_or(e.result_code='terminated')
  UNION ALL
  SELECT coalesce(t.provider_created_at,f.occurred_at),
    t.provider_created_at IS NULL AND f.occurred_at>=timing.paid_at+interval '720 hours'
  FROM early_bird_payment_full_refunds f
  LEFT JOIN lm_provider_refund_times t ON t.provider_refund_id=f.provider_refund_id::text
    AND t.source_id=f.intent_id AND t.source_kind='wave'
  JOIN early_bird_composite_intents i ON i.id=f.intent_id AND i.user_id=f.user_id AND i.total_minor=f.amount_minor
  WHERE f.intent_id=l.wave_intent_id AND f.user_id=l.resident_user_id
  UNION ALL
  SELECT max(coalesce(t.provider_created_at,f.observed_at)),
    bool_or(t.provider_created_at IS NULL AND f.observed_at>=timing.paid_at+interval '720 hours')
      AND NOT coalesce(bool_or(t.provider_created_at>=timing.paid_at+interval '720 hours'),false)
  FROM early_bird_deferred_refund_facts f
  LEFT JOIN lm_provider_refund_times t ON t.provider_refund_id=f.provider_refund_id::text
    AND t.source_id=f.invoice_id AND t.source_kind='deferred'
  JOIN early_bird_deferred_invoices i ON i.id=f.invoice_id AND i.user_id=f.user_id AND i.stage='subscription'
  WHERE f.invoice_id=l.deferred_invoice_id AND f.user_id=l.resident_user_id
  GROUP BY i.amount_minor HAVING sum(f.amount_minor)=i.amount_minor
) refund ON refund.full_at IS NOT NULL;
--> statement-breakpoint
UPDATE lm_commissions_log l SET refunded_at=v.refunded_at,refund_timing_under_review=v.timing_review_required
    FROM lm_commission_positions v
WHERE v.transaction_id=l.transaction_id AND (v.refunded_at IS NOT NULL OR v.timing_review_required);
--> statement-breakpoint
-- Canonical provider processing and commission insertion can arrive in either order.
-- Retain the verified reversal even if erasure later removes source evidence.
CREATE FUNCTION lm_record_commission_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME='lm_commissions_log' THEN
    target:=NEW.transaction_id;
  ELSIF TG_TABLE_NAME='expert_residency_provider_event_inbox' THEN
    SELECT l.transaction_id INTO target FROM expert_first_residency_settlements s
      JOIN lm_commissions_log l ON l.first_settlement_id=s.id WHERE s.qualifying_order_id=NEW.order_id;
  ELSIF TG_TABLE_NAME='lm_provider_refund_times' THEN
    SELECT transaction_id INTO target FROM lm_commissions_log
      WHERE (NEW.source_kind='wave' AND wave_intent_id=NEW.source_id)
        OR (NEW.source_kind='deferred' AND deferred_invoice_id=NEW.source_id);
  ELSIF TG_TABLE_NAME='early_bird_payment_full_refunds' THEN
    SELECT transaction_id INTO target FROM lm_commissions_log WHERE wave_intent_id=NEW.intent_id;
  ELSE
    SELECT transaction_id INTO target FROM lm_commissions_log WHERE deferred_invoice_id=NEW.invoice_id;
  END IF;
  IF target IS NOT NULL THEN
    PERFORM 1 FROM lm_commissions_log WHERE transaction_id=target FOR UPDATE;
    UPDATE lm_commissions_log l SET refunded_at=v.refunded_at,refund_timing_under_review=v.timing_review_required
    FROM lm_commission_positions v
      WHERE l.transaction_id=target AND v.transaction_id=target AND (l.refunded_at,l.refund_timing_under_review) IS DISTINCT FROM (v.refunded_at,v.timing_review_required);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION lm_record_commission_refund() FROM PUBLIC;
CREATE TRIGGER lm_refund_on_verified_time AFTER INSERT ON lm_provider_refund_times
  FOR EACH ROW EXECUTE FUNCTION lm_record_commission_refund();
CREATE TRIGGER lm_refund_on_accrual AFTER INSERT ON lm_commissions_log
  FOR EACH ROW EXECUTE FUNCTION lm_record_commission_refund();
CREATE TRIGGER lm_refund_on_residency AFTER INSERT OR UPDATE OF status ON expert_residency_provider_event_inbox
  FOR EACH ROW WHEN (NEW.event_kind='refunded' AND NEW.status='processed' AND NEW.result_code='terminated')
  EXECUTE FUNCTION lm_record_commission_refund();
CREATE TRIGGER lm_refund_on_wave AFTER INSERT ON early_bird_payment_full_refunds
  FOR EACH ROW EXECUTE FUNCTION lm_record_commission_refund();
CREATE TRIGGER lm_refund_on_deferred AFTER INSERT ON early_bird_deferred_refund_facts
  FOR EACH ROW EXECUTE FUNCTION lm_record_commission_refund();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_accrue(settlement uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; target_resident uuid; source_type text; paid_at timestamptz;
BEGIN
  SELECT s.resident,s.source_kind,s.paid_at INTO target_resident,source_type,paid_at FROM lm_verified_commission_sources s WHERE s.payment_id=settlement;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_attributions a ON a.partner_id=partner.id
    WHERE a.resident_user_id=target_resident AND partner.is_current
      AND partner.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED') FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  -- A delayed or concurrent delivery may expose multiple verified payments.
  -- All currently known sources compete on payment time for the same unique expert.
  SELECT s.payment_id,s.source_kind,s.paid_at INTO settlement,source_type,paid_at
    FROM lm_verified_commission_sources s WHERE s.resident=target_resident
    ORDER BY s.paid_at,s.source_kind,s.payment_id LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO lm_commissions_log(partner_id,resident_user_id,first_settlement_id,wave_intent_id,deferred_invoice_id,confirmed_payment_at)
    VALUES(p.id,target_resident,CASE WHEN source_type='residency' THEN settlement END,
      CASE WHEN source_type='wave' THEN settlement END, CASE WHEN source_type='deferred' THEN settlement END,paid_at) ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_profile(tg bigint) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('status',p.status,'promo_code',p.promo_code,'unblock_date',p.unblock_date,
    'request_id',c.id,'contract_state',c.state,'clicks',a.clicks,'registrations',a.registrations,
    'paid',l.paid,'total_earned',l.total,'balance',l.balance,'available',l.available,'pending',l.pending,'under_review',l.under_review)
  FROM partners_lm_temp p
  CROSS JOIN LATERAL (
    SELECT count(*) clicks,count(registered_at) registrations FROM lm_attributions WHERE partner_id=p.id
  ) a
  CROSS JOIN LATERAL (
    SELECT count(*) paid,coalesce(sum(amount),0) total,
      coalesce(sum(amount) FILTER (WHERE payment_status <> 'PAID'),0) balance,
      coalesce(sum(amount) FILTER (WHERE payment_status='ACCRUED' AND NOT timing_review_required AND eligible_at<=statement_timestamp()),0) available,
      coalesce(sum(amount) FILTER (WHERE payment_status='ACCRUED' AND NOT timing_review_required AND eligible_at>statement_timestamp()),0) pending,
      coalesce(sum(amount) FILTER (WHERE payment_status='ACCRUED' AND timing_review_required),0) under_review
    FROM lm_commission_positions WHERE partner_id=p.id AND refunded_at IS NULL
  ) l
  LEFT JOIN LATERAL (SELECT id,state FROM lm_contract_requests WHERE partner_id=p.id
    ORDER BY created_at DESC,id DESC LIMIT 1) c ON true
  WHERE tg_user_id=tg AND is_current
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_request_payout(tg bigint, details jsonb, terminate boolean) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; available numeric; request uuid; recipient jsonb; partner_name text; item record; eligible_ids uuid[]; has_pending boolean;
BEGIN
  SELECT * INTO p FROM partners_lm_temp WHERE tg_user_id=tg AND is_current FOR UPDATE;
  IF NOT FOUND OR p.status<>'CONTRACTED' OR terminate IS NULL THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM lm_payout_requests WHERE partner_id=p.id AND status IN ('REQUESTED','APPROVED_BY_ADMIN')) THEN RETURN NULL; END IF;
  IF terminate THEN
    -- Lock winner defines ordering against simultaneously settling payments.
    -- Include committed late-evidence facts even if the worker has not run.
    FOR item IN SELECT s.payment_id FROM lm_verified_commission_sources s
      JOIN lm_attributions a ON a.resident_user_id=s.resident AND a.partner_id=p.id
      WHERE NOT EXISTS(SELECT 1 FROM lm_commissions_log l WHERE l.resident_user_id=s.resident)
      ORDER BY s.paid_at,s.source_kind,s.payment_id
    LOOP
      PERFORM lm_accrue(item.payment_id);
    END LOOP;
  END IF;
  -- A verified refund can hold a ledger lock before its transaction commits.
  -- Re-read positions in a fresh statement after locks have been acquired.
  PERFORM 1 FROM lm_commissions_log WHERE partner_id=p.id AND payment_status='ACCRUED'
    ORDER BY transaction_id FOR UPDATE;
  SELECT coalesce(sum(amount) FILTER (WHERE NOT timing_review_required AND eligible_at<=statement_timestamp()),0),
      array_agg(transaction_id) FILTER (WHERE NOT timing_review_required AND eligible_at<=statement_timestamp()),
      coalesce(bool_or(timing_review_required OR eligible_at>statement_timestamp()),false)
    INTO available,eligible_ids,has_pending
    FROM lm_commission_positions WHERE partner_id=p.id AND payment_status='ACCRUED' AND refunded_at IS NULL;
  -- A final request must preserve the partner and all remaining earnings until they mature.
  IF terminate AND has_pending THEN RETURN NULL; END IF;
  IF NOT terminate AND available<10000 THEN RETURN NULL; END IF;
  IF available=0 THEN recipient='{}'::jsonb;
  ELSIF jsonb_typeof(details->'card_ref')='string' THEN
    SELECT jsonb_build_object('card_ref',lm_card_id,'last4',lm_card_last4,'bank',lm_card_bank)
      INTO recipient FROM partners_lm_active WHERE partner_id=p.id AND lm_card_id::text=details->>'card_ref';
    IF recipient IS NULL THEN RETURN NULL; END IF;
  ELSIF jsonb_typeof(details)='object' AND details ?& ARRAY['account','bank']
    AND jsonb_typeof(details->'account')='string' AND details->>'account' ~ '^[0-9]{20}$'
    AND jsonb_typeof(details->'bank')='string' AND length(trim(details->>'bank')) BETWEEN 1 AND 160 THEN
    recipient=jsonb_build_object('account',details->>'account','bank',details->>'bank');
  ELSE RETURN NULL;
  END IF;
  SELECT full_name INTO STRICT partner_name FROM partners_lm_active WHERE partner_id=p.id;
  INSERT INTO lm_payout_requests(partner_id,amount_requested,recipient_details_snapshot,is_final,card_envelope)
    VALUES(p.id,available,recipient,terminate,
      CASE WHEN recipient ? 'card_ref' THEN (SELECT lm_card_envelope FROM partners_lm_active WHERE partner_id=p.id) END)
    RETURNING request_id INTO request;
  -- The only recoverable destination is on its request. Never retain staged inputs.
  UPDATE partners_lm_active SET lm_card_id=NULL,lm_card_last4=NULL,lm_card_bank=NULL,lm_card_envelope=NULL WHERE partner_id=p.id AND lm_card_id IS NOT NULL;
  UPDATE lm_commissions_log SET payment_status='IN_BATCH',payout_batch_id=request
    WHERE transaction_id=ANY(eligible_ids) AND partner_id=p.id AND payment_status='ACCRUED';
  IF terminate THEN
    UPDATE partners_lm_temp SET status='TERMINATED_PENDING_PAYMENT',unblock_date=clock_timestamp()+interval '30 days' WHERE id=p.id;
  END IF;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_payout',tg,request,
    jsonb_build_object('amount',available,'full_name',partner_name,'details',
      (SELECT recipient_details_snapshot FROM lm_payout_requests WHERE request_id=request)));
  RETURN request;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_decide_payout(request uuid, action text, reason_text text, actor bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; r lm_payout_requests%ROWTYPE; reserved numeric; partner_name text;
BEGIN
  IF actor IS NULL OR actor <= 0 OR action IS NULL OR action NOT IN ('approve','reject','bank_declined')
    OR (action IN ('reject','bank_declined') AND (reason_text IS NULL OR length(trim(reason_text)) NOT BETWEEN 1 AND 500))
    THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_payout_requests pay ON pay.partner_id=partner.id
    WHERE pay.request_id=request AND partner.is_current FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO r FROM lm_payout_requests WHERE request_id=request
    AND status=CASE action WHEN 'bank_declined' THEN 'APPROVED_BY_ADMIN' ELSE 'REQUESTED' END FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM lm_commissions_log WHERE payout_batch_id=request AND payment_status='IN_BATCH'
    ORDER BY transaction_id FOR UPDATE;
  SELECT coalesce(sum(amount),0) INTO reserved FROM lm_commissions_log
    WHERE payout_batch_id=request AND partner_id=p.id AND payment_status='IN_BATCH';
  IF r.amount_requested<>reserved THEN RAISE EXCEPTION 'lm_payout_batch_inconsistent'; END IF;
  IF action='approve' AND EXISTS(SELECT 1 FROM lm_commission_positions WHERE payout_batch_id=request
      AND payment_status='IN_BATCH' AND (refunded_at IS NOT NULL OR timing_review_required OR eligible_at>statement_timestamp())) THEN RETURN false; END IF;
  IF action='approve' THEN
    UPDATE lm_payout_requests SET status='APPROVED_BY_ADMIN',reviewed_at=clock_timestamp(),reviewed_by=actor
      WHERE request_id=request;
    SELECT full_name INTO STRICT partner_name FROM partners_lm_active WHERE partner_id=p.id;
    INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_payout_approved',p.tg_user_id,request,
      jsonb_build_object('amount',r.amount_requested,'full_name',partner_name,'details',r.recipient_details_snapshot));
  ELSE
    UPDATE lm_commissions_log SET payment_status='ACCRUED',payout_batch_id=NULL
      WHERE payout_batch_id=request AND partner_id=p.id AND payment_status='IN_BATCH';
    UPDATE lm_payout_requests SET status='REJECTED',card_envelope=NULL,
      reviewed_at=coalesce(reviewed_at,clock_timestamp()), reviewed_by=coalesce(reviewed_by,actor),
      bank_declined_at=CASE WHEN action='bank_declined' THEN clock_timestamp() END,
      bank_declined_by=CASE WHEN action='bank_declined' THEN actor END
      WHERE request_id=request;
    -- The closure was conditional on the final transfer; no payment was made.
    IF r.is_final THEN UPDATE partners_lm_temp SET status='CONTRACTED',unblock_date=NULL WHERE id=p.id; END IF;
    INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('promo_payout_rejected',p.tg_user_id,request,
      jsonb_build_object('reason',trim(reason_text),'amount',reserved,'is_final',r.is_final));
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_mark_paid(request uuid, actor bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; r lm_payout_requests%ROWTYPE; reserved numeric; remaining numeric;
BEGIN
  IF actor IS NULL OR actor<=0 THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_payout_requests pay ON pay.partner_id=partner.id
    WHERE pay.request_id=request AND partner.is_current FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO r FROM lm_payout_requests WHERE request_id=request AND status='APPROVED_BY_ADMIN' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM lm_commissions_log WHERE payout_batch_id=request AND payment_status='IN_BATCH'
    ORDER BY transaction_id FOR UPDATE;
  SELECT coalesce(sum(amount),0) INTO reserved FROM lm_commissions_log
    WHERE payout_batch_id=request AND payment_status='IN_BATCH';
  IF r.amount_requested<>reserved THEN RAISE EXCEPTION 'lm_payout_batch_inconsistent'; END IF;
  IF EXISTS(SELECT 1 FROM lm_commission_positions WHERE payout_batch_id=request
      AND payment_status='IN_BATCH' AND (refunded_at IS NOT NULL OR timing_review_required OR eligible_at>statement_timestamp())) THEN RETURN false; END IF;
  UPDATE lm_commissions_log SET payment_status='PAID' WHERE payout_batch_id=request AND payment_status='IN_BATCH';
  UPDATE lm_payout_requests SET status='PAID',actor_tg=actor,processed_at=clock_timestamp() WHERE request_id=request;
  UPDATE lm_payout_requests SET card_envelope=NULL WHERE partner_id=p.id AND card_envelope IS NOT NULL AND (request_id<>request OR r.is_final);
  IF r.is_final THEN
    UPDATE partners_lm_temp SET status='CLOSED' WHERE id=p.id;
    UPDATE partners_lm_active SET lm_card_id=NULL,lm_card_last4=NULL,lm_card_bank=NULL,lm_card_envelope=NULL WHERE partner_id=p.id;
  END IF;
  SELECT coalesce(sum(amount),0) INTO remaining FROM lm_commission_positions
    WHERE partner_id=p.id AND payment_status<>'PAID' AND refunded_at IS NULL;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('promo_paid',p.tg_user_id,request,jsonb_build_object('balance',remaining));
  RETURN true;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_reconcile_commissions(batch_size integer) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE item record; accrued integer:=0;
BEGIN
  FOR item IN SELECT s.payment_id FROM lm_verified_commission_sources s
    JOIN lm_attributions a ON a.resident_user_id=s.resident
    JOIN partners_lm_temp p ON p.id=a.partner_id AND p.is_current AND p.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED')
    WHERE NOT EXISTS(SELECT 1 FROM lm_commissions_log l WHERE l.resident_user_id=s.resident)
    ORDER BY p.id,s.paid_at,s.source_kind,s.payment_id LIMIT least(greatest(coalesce(batch_size,0),0),100)
  LOOP
    IF lm_accrue(item.payment_id) THEN accrued:=accrued+1; END IF;
  END LOOP;
  -- Retain reversals first seen across simultaneous provider and accrual transactions.
  UPDATE lm_commissions_log l SET refunded_at=v.refunded_at,refund_timing_under_review=v.timing_review_required
    FROM lm_commission_positions v
    WHERE l.transaction_id=v.transaction_id AND (l.refunded_at,l.refund_timing_under_review) IS DISTINCT FROM (v.refunded_at,v.timing_review_required);
  -- Notify once per partner when an ordinary withdrawal first becomes available.
  FOR item IN SELECT p.id,p.tg_user_id,p.status FROM partners_lm_temp p
    WHERE p.is_current AND p.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED')
      AND NOT EXISTS(SELECT 1 FROM lm_events e WHERE e.kind='promo_threshold' AND e.tg_user_id=p.tg_user_id)
      AND (SELECT sum(v.amount) FROM lm_commission_positions v WHERE v.partner_id=p.id AND v.payment_status='ACCRUED'
        AND v.eligible_at<=statement_timestamp() AND v.refunded_at IS NULL AND NOT v.timing_review_required)>=10000
    ORDER BY p.id LIMIT least(greatest(coalesce(batch_size,0),0),100) FOR UPDATE OF p SKIP LOCKED
  LOOP
    INSERT INTO lm_events(kind,tg_user_id,request_id,payload)
      SELECT 'promo_threshold',item.tg_user_id,item.id,jsonb_build_object('balance',sum(v.amount),'status',item.status)
      FROM lm_commission_positions v WHERE v.partner_id=item.id AND v.payment_status='ACCRUED'
        AND v.eligible_at<=statement_timestamp() AND v.refunded_at IS NULL AND NOT v.timing_review_required
        AND NOT EXISTS(SELECT 1 FROM lm_events e WHERE e.kind='promo_threshold' AND e.tg_user_id=item.tg_user_id)
      HAVING sum(v.amount)>=10000;
  END LOOP;
  RETURN accrued;
END $$;
