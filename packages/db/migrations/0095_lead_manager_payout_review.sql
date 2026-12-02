-- Approval records a review of the reserved batch. Only a separate confirmation
-- of the completed bank transfer can pay it. Historical PAID rows stay valid.
ALTER TABLE lm_payout_requests DROP CONSTRAINT lm_payout_requests_status_check;
ALTER TABLE lm_payout_requests
  ADD COLUMN bank_declined_at timestamptz,
  ADD COLUMN bank_declined_by bigint CHECK (bank_declined_by > 0),
  ADD CONSTRAINT lm_payout_requests_bank_decline_check CHECK (
    (bank_declined_at IS NULL) = (bank_declined_by IS NULL)
    AND (bank_declined_at IS NULL OR (status='REJECTED' AND reviewed_at IS NOT NULL AND bank_declined_at>=reviewed_at))),
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN reviewed_by bigint CHECK (reviewed_by > 0),
  ADD CONSTRAINT lm_payout_requests_status_check CHECK (status IN
    ('REQUESTED','APPROVED_BY_ADMIN','REJECTED','PAID','ERASED_REVIEW')),
  ADD CONSTRAINT lm_payout_requests_review_check CHECK (
    (reviewed_at IS NULL) = (reviewed_by IS NULL)
    AND (status NOT IN ('APPROVED_BY_ADMIN','REJECTED') OR reviewed_at IS NOT NULL)
    AND (status <> 'REQUESTED' OR reviewed_at IS NULL));
DROP INDEX lm_payout_one_open;
CREATE UNIQUE INDEX lm_payout_one_open ON lm_payout_requests(partner_id)
  WHERE status IN ('REQUESTED','APPROVED_BY_ADMIN');
--> statement-breakpoint
ALTER TABLE lm_events DROP CONSTRAINT lm_events_kind_check;
ALTER TABLE lm_events ADD CONSTRAINT lm_events_kind_check CHECK (kind IN
  ('staff_contract','staff_scan','staff_help','staff_payout','promo_approved',
   'promo_rejected','promo_docs','promo_paid','promo_threshold','promo_accrued',
   'staff_payout_approved','promo_payout_rejected'));
--> statement-breakpoint
CREATE FUNCTION lm_decide_payout(request uuid, action text, reason_text text, actor bigint) RETURNS boolean LANGUAGE plpgsql AS $$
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
  SELECT coalesce(sum(amount),0) INTO reserved FROM lm_commissions_log
    WHERE payout_batch_id=request AND partner_id=p.id AND payment_status='IN_BATCH';
  IF r.amount_requested<>reserved THEN RAISE EXCEPTION 'lm_payout_batch_inconsistent'; END IF;
  IF action='approve' THEN
    UPDATE lm_payout_requests SET status='APPROVED_BY_ADMIN',reviewed_at=clock_timestamp(),reviewed_by=actor
      WHERE request_id=request;
    SELECT full_name INTO STRICT partner_name FROM partners_lm_active WHERE partner_id=p.id;
    INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_payout_approved',p.tg_user_id,request,
      jsonb_build_object('amount',r.amount_requested,'full_name',partner_name,'details',r.recipient_details_snapshot));
  ELSE
    UPDATE lm_commissions_log SET payment_status='ACCRUED',payout_batch_id=NULL
      WHERE payout_batch_id=request AND partner_id=p.id AND payment_status='IN_BATCH';
    UPDATE lm_payout_requests SET status='REJECTED',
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
CREATE OR REPLACE FUNCTION lm_request_payout(tg bigint, details jsonb, terminate boolean) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; available numeric; request uuid; partner_name text; item record;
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
      ORDER BY s.payment_id
    LOOP
      PERFORM lm_accrue(item.payment_id);
    END LOOP;
  END IF;
  SELECT coalesce(sum(amount),0) INTO available FROM lm_commissions_log
    WHERE partner_id=p.id AND payment_status='ACCRUED';
  IF NOT terminate AND available<10000 THEN RETURN NULL; END IF;
  IF available>0 AND (jsonb_typeof(details) IS DISTINCT FROM 'object' OR
    NOT (details ?& ARRAY['account','bank']) OR jsonb_typeof(details->'account')<>'string' OR
    jsonb_typeof(details->'bank')<>'string' OR details->>'account' !~ '^[0-9]{20}$'
    OR length(trim(details->>'bank')) NOT BETWEEN 1 AND 160) THEN RETURN NULL; END IF;
  SELECT full_name INTO STRICT partner_name FROM partners_lm_active WHERE partner_id=p.id;
  INSERT INTO lm_payout_requests(partner_id,amount_requested,recipient_details_snapshot,is_final)
    VALUES(p.id,available,CASE WHEN available=0 THEN '{}'::jsonb
      ELSE jsonb_build_object('account',details->>'account','bank',details->>'bank') END,terminate)
    RETURNING request_id INTO request;
  UPDATE lm_commissions_log SET payment_status='IN_BATCH',payout_batch_id=request
    WHERE partner_id=p.id AND payment_status='ACCRUED';
  IF terminate THEN
    UPDATE partners_lm_temp SET status='TERMINATED_PENDING_PAYMENT',unblock_date=clock_timestamp()+interval '30 days' WHERE id=p.id;
  END IF;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_payout',tg,request,
    jsonb_build_object('amount',available,'full_name',partner_name,'details',
      (SELECT recipient_details_snapshot FROM lm_payout_requests WHERE request_id=request)));
  RETURN request;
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
  SELECT coalesce(sum(amount),0) INTO reserved FROM lm_commissions_log
    WHERE payout_batch_id=request AND payment_status='IN_BATCH';
  IF r.amount_requested<>reserved THEN RAISE EXCEPTION 'lm_payout_batch_inconsistent'; END IF;
  UPDATE lm_commissions_log SET payment_status='PAID' WHERE payout_batch_id=request AND payment_status='IN_BATCH';
  UPDATE lm_payout_requests SET status='PAID',actor_tg=actor,processed_at=clock_timestamp() WHERE request_id=request;
  IF r.is_final THEN UPDATE partners_lm_temp SET status='CLOSED' WHERE id=p.id; END IF;
  SELECT coalesce(sum(amount),0) INTO remaining FROM lm_commissions_log WHERE partner_id=p.id AND payment_status<>'PAID';
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('promo_paid',p.tg_user_id,request,jsonb_build_object('balance',remaining));
  RETURN true;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lm_erase(tg bigint, scope_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; subject uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('lm-erasure:'||tg,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('lm-consent:'||tg,0));
  SELECT user_id INTO subject FROM channel_identities WHERE provider='telegram'
    AND external_id=tg::text AND bot_key=scope_key;
  FOR p IN SELECT * FROM partners_lm_temp WHERE tg_user_id=tg AND bot_key=scope_key ORDER BY id FOR UPDATE
  LOOP
    UPDATE lm_payout_requests SET recipient_details_snapshot='{}',
      status=CASE WHEN status IN ('REQUESTED','APPROVED_BY_ADMIN') THEN 'ERASED_REVIEW' ELSE status END WHERE partner_id=p.id;
    UPDATE partners_lm_active SET tg_user_id=NULL,full_name='',inn='',tax_status='',region='',email='',
      phone_number='',contract_scan_file_id='' WHERE partner_id=p.id;
    UPDATE lm_contract_requests SET fields='{}',file_id=NULL,media_type=NULL,reason=NULL,state='erased' WHERE partner_id=p.id;
    DELETE FROM lm_attributions WHERE partner_id=p.id;
    UPDATE partners_lm_temp SET status='CLOSED',is_current=false,tg_user_id=NULL,promo_code=NULL,unblock_date=NULL
      WHERE id=p.id;
  END LOOP;
  DELETE FROM lm_attributions WHERE tg_user_id=tg AND bot_key=scope_key;
  DELETE FROM lm_events WHERE tg_user_id=tg;
  DELETE FROM lm_promo_dialogs WHERE tg_user_id=tg;
  IF subject IS NOT NULL THEN UPDATE users SET has_lm_role=false,lm_status='NONE' WHERE id=subject; END IF;
END $$;
