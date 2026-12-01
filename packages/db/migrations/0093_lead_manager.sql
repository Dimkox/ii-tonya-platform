-- LM is a separate partner programme. Its lifetime and balance never depend on the
-- existing waitlist role. All monetary values in the LM tables below are in RUB.
ALTER TABLE users ADD COLUMN has_lm_role boolean NOT NULL DEFAULT false,
  ADD COLUMN lm_status text NOT NULL DEFAULT 'NONE'
    CHECK (lm_status IN ('NONE','GUEST','PENDING_APPROVAL','CONTRACTED','TERMINATED'));
--> statement-breakpoint
CREATE TABLE partners_lm_temp (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tg_user_id bigint CHECK (tg_user_id > 0),
  bot_key text NOT NULL CHECK (length(bot_key) BETWEEN 1 AND 128),
  promo_code text UNIQUE CHECK (promo_code ~ '^LM_[0-9]+_[A-F0-9]{16}$'),
  status text NOT NULL DEFAULT 'ACTIVE_GUEST' CHECK (status IN
    ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED','TERMINATED_PENDING_PAYMENT','CLOSED')),
  is_current boolean NOT NULL DEFAULT true,
  consent_pd_given boolean NOT NULL CHECK (consent_pd_given),
  created_at timestamptz NOT NULL DEFAULT now(),
  unblock_date timestamptz,
  CHECK (is_current OR status='CLOSED'),
  CHECK (NOT is_current OR (tg_user_id IS NOT NULL AND promo_code IS NOT NULL))
);
CREATE UNIQUE INDEX partners_lm_current_tg ON partners_lm_temp(tg_user_id) WHERE is_current;
--> statement-breakpoint
CREATE TABLE lm_contract_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners_lm_temp(id),
  fields jsonb NOT NULL CHECK (jsonb_typeof(fields)='object'),
  state text NOT NULL DEFAULT 'awaiting_scan' CHECK (state IN
    ('awaiting_scan','pending','changes_requested','rejected','approved','erased')),
  file_id text,
  media_type text CHECK (media_type IN ('photo','document')),
  reason text,
  actor_tg bigint,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state NOT IN ('approved','pending') OR (file_id IS NOT NULL AND media_type IS NOT NULL))
);
CREATE UNIQUE INDEX lm_contract_open ON lm_contract_requests(partner_id) WHERE state NOT IN ('rejected','erased');
--> statement-breakpoint
CREATE TABLE partners_lm_active (
  partner_id uuid PRIMARY KEY REFERENCES partners_lm_temp(id),
  contract_id uuid NOT NULL UNIQUE REFERENCES lm_contract_requests(id),
  tg_user_id bigint,
  full_name text NOT NULL, inn text NOT NULL, tax_status text NOT NULL,
  region text NOT NULL, email text NOT NULL, phone_number text NOT NULL,
  contract_scan_file_id text NOT NULL, admin_approved_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE lm_attributions (
  tg_user_id bigint PRIMARY KEY CHECK (tg_user_id > 0),
  bot_key text NOT NULL,
  partner_id uuid NOT NULL REFERENCES partners_lm_temp(id),
  resident_user_id uuid UNIQUE REFERENCES users(id),
  clicked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  registered_at timestamptz,
  CHECK ((resident_user_id IS NULL) = (registered_at IS NULL))
);
CREATE INDEX lm_attribution_partner ON lm_attributions(partner_id);
--> statement-breakpoint
CREATE TABLE lm_payout_requests (
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners_lm_active(partner_id),
  amount_requested numeric(14,2) NOT NULL CHECK (amount_requested >= 0),
  recipient_details_snapshot jsonb NOT NULL,
  is_final boolean NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED' CHECK(status IN ('REQUESTED','PAID','ERASED_REVIEW')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz, actor_tg bigint,
  CHECK ((status='PAID')=(processed_at IS NOT NULL AND actor_tg IS NOT NULL)),
  UNIQUE (request_id,partner_id)
);
CREATE UNIQUE INDEX lm_payout_one_open ON lm_payout_requests(partner_id) WHERE status='REQUESTED';
--> statement-breakpoint
CREATE TABLE lm_commissions_log (
  transaction_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners_lm_temp(id),
  resident_user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  first_settlement_id uuid UNIQUE REFERENCES expert_first_residency_settlements(id),
  wave_intent_id uuid UNIQUE,
  deferred_invoice_id uuid UNIQUE,
  CHECK (num_nonnulls(first_settlement_id,wave_intent_id,deferred_invoice_id)=1),
  amount numeric(14,2) NOT NULL DEFAULT 1000 CHECK (amount=1000),
  currency text NOT NULL DEFAULT 'RUB' CHECK(currency='RUB'),
  payment_status text NOT NULL DEFAULT 'ACCRUED' CHECK(payment_status IN ('ACCRUED','IN_BATCH','PAID')),
  payout_batch_id uuid,
  date_created timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((payment_status='ACCRUED')=(payout_batch_id IS NULL)),
  FOREIGN KEY (payout_batch_id,partner_id) REFERENCES lm_payout_requests(request_id,partner_id)
);
CREATE INDEX lm_commissions_partner ON lm_commissions_log(partner_id,payment_status);
--> statement-breakpoint
CREATE TABLE lm_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL CHECK (kind IN
    ('staff_contract','staff_scan','staff_help','staff_payout','promo_approved','promo_rejected','promo_docs','promo_paid','promo_threshold')),
  tg_user_id bigint NOT NULL, request_id uuid NOT NULL,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_at timestamptz, delivered_at timestamptz
);
CREATE INDEX lm_events_pending ON lm_events(created_at,id) WHERE delivered_at IS NULL;
--> statement-breakpoint
CREATE TABLE lm_promo_dialogs (
  bot_id text NOT NULL, tg_user_id bigint NOT NULL, step text NOT NULL DEFAULT 'idle',
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), draft jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(bot_id,tg_user_id)
);
CREATE TABLE lm_promo_updates (
  bot_id text NOT NULL, update_id bigint NOT NULL, continue_enrollment boolean NOT NULL DEFAULT false, PRIMARY KEY(bot_id,update_id)
);
--> statement-breakpoint
CREATE FUNCTION lm_profile(tg bigint) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('status',p.status,'promo_code',p.promo_code,'unblock_date',p.unblock_date,
    'request_id',c.id,'contract_state',c.state,'clicks',a.clicks,'registrations',a.registrations,
    'paid',l.paid,'total_earned',l.total,'balance',l.balance,'available',l.available)
  FROM partners_lm_temp p
  CROSS JOIN LATERAL (
    SELECT count(*) clicks,count(registered_at) registrations FROM lm_attributions WHERE partner_id=p.id
  ) a
  CROSS JOIN LATERAL (
    SELECT count(*) paid,coalesce(sum(amount),0) total,
      coalesce(sum(amount) FILTER (WHERE payment_status <> 'PAID'),0) balance,
      coalesce(sum(amount) FILTER (WHERE payment_status='ACCRUED'),0) available
    FROM lm_commissions_log WHERE partner_id=p.id
  ) l
  LEFT JOIN LATERAL (SELECT id,state FROM lm_contract_requests WHERE partner_id=p.id
    ORDER BY created_at DESC,id DESC LIMIT 1) c ON true
  WHERE tg_user_id=tg AND is_current
$$;
--> statement-breakpoint
CREATE FUNCTION lm_sync_role(subject uuid, partner_status text) RETURNS void LANGUAGE sql AS $$
  UPDATE users SET has_lm_role=partner_status NOT IN ('TERMINATED_PENDING_PAYMENT','CLOSED'),
    lm_status=CASE partner_status WHEN 'ACTIVE_GUEST' THEN 'GUEST' WHEN 'PENDING_APPROVAL' THEN 'PENDING_APPROVAL'
      WHEN 'CONTRACTED' THEN 'CONTRACTED' ELSE 'TERMINATED' END
  WHERE id=subject
$$;
--> statement-breakpoint
CREATE FUNCTION lm_partner_role_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE subject uuid;
BEGIN
  SELECT user_id INTO subject FROM channel_identities WHERE provider='telegram' AND status='active'
    AND external_id=NEW.tg_user_id::text AND external_chat_id=external_id AND bot_key=NEW.bot_key;
  IF subject IS NOT NULL THEN PERFORM lm_sync_role(subject,NEW.status); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER lm_partner_role_changed AFTER INSERT OR UPDATE OF status ON partners_lm_temp
  FOR EACH ROW EXECUTE FUNCTION lm_partner_role_changed();
--> statement-breakpoint
CREATE FUNCTION lm_identity_added() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE partner_status text;
BEGIN
  SELECT p.status INTO partner_status FROM partners_lm_temp p WHERE p.tg_user_id=NEW.external_id::bigint
    AND p.bot_key=NEW.bot_key AND p.is_current;
  IF FOUND THEN PERFORM lm_sync_role(NEW.user_id,partner_status); END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION lm_identity_added() FROM PUBLIC;
CREATE TRIGGER lm_identity_added AFTER INSERT OR UPDATE OF status ON channel_identities FOR EACH ROW
  WHEN (NEW.provider='telegram' AND NEW.status='active' AND NEW.external_chat_id=NEW.external_id
    AND NEW.external_id ~ '^[1-9][0-9]{0,15}$') EXECUTE FUNCTION lm_identity_added();
--> statement-breakpoint
CREATE FUNCTION lm_consent(tg bigint, scope_key text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE;
BEGIN
  IF tg IS NULL OR tg<=0 OR scope_key IS NULL OR length(scope_key) NOT BETWEEN 1 AND 128 THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lm-consent:'||tg,0));
  SELECT * INTO p FROM partners_lm_temp WHERE tg_user_id=tg AND is_current FOR UPDATE;
  IF FOUND THEN
    IF p.bot_key<>scope_key THEN RETURN NULL; END IF;
    IF p.status<>'CLOSED' OR p.unblock_date>clock_timestamp() THEN RETURN lm_profile(tg); END IF;
    UPDATE partners_lm_temp SET is_current=false WHERE id=p.id;
  END IF;
  INSERT INTO partners_lm_temp(tg_user_id,bot_key,promo_code,consent_pd_given)
    VALUES(tg,scope_key,'LM_'||tg||'_'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,16)),true);
  RETURN lm_profile(tg);
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_attribute(tg bigint, code text, scope_key text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE;
BEGIN
  SELECT * INTO p FROM partners_lm_temp WHERE promo_code=upper(code) AND is_current AND bot_key=scope_key
    AND status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED') FOR SHARE;
  IF NOT FOUND OR tg IS NULL OR tg<=0 OR tg=p.tg_user_id THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM channel_identities c JOIN expert_promo_registrations r ON r.user_id=c.user_id
    WHERE c.provider='telegram' AND c.external_id=tg::text AND c.external_chat_id=c.external_id
      AND c.status='active' AND c.bot_key=scope_key) THEN RETURN false; END IF;
  INSERT INTO lm_attributions(tg_user_id,bot_key,partner_id) VALUES(tg,scope_key,p.id)
    ON CONFLICT(tg_user_id) DO NOTHING;
  RETURN EXISTS(SELECT 1 FROM lm_attributions WHERE tg_user_id=tg AND bot_key=scope_key AND partner_id=p.id
    AND resident_user_id IS NULL);
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_registration_added() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  UPDATE lm_attributions a SET resident_user_id=NEW.user_id,registered_at=clock_timestamp()
  FROM channel_identities c WHERE c.user_id=NEW.user_id AND c.provider='telegram' AND c.status='active'
    AND c.external_id=c.external_chat_id AND c.bot_key=a.bot_key AND c.external_id=a.tg_user_id::text
    AND a.resident_user_id IS NULL AND NEW.referrer_user_id IS NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION lm_registration_added() FROM PUBLIC;
CREATE TRIGGER lm_registration_added AFTER INSERT ON expert_promo_registrations
  FOR EACH ROW EXECUTE FUNCTION lm_registration_added();
--> statement-breakpoint
CREATE FUNCTION lm_submit_contract(tg bigint, form jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; request uuid;
BEGIN
  SELECT * INTO p FROM partners_lm_temp WHERE tg_user_id=tg AND is_current FOR UPDATE;
  IF NOT FOUND OR p.status<>'ACTIVE_GUEST' OR jsonb_typeof(form) IS DISTINCT FROM 'object'
    OR NOT (form ?& ARRAY['full_name','inn','tax_status','region','email','phone'])
    OR EXISTS(SELECT 1 FROM jsonb_each(form) f WHERE jsonb_typeof(f.value)<>'string')
    OR length(form::text)>4000 OR form->>'tax_status' NOT IN ('SELF_EMPLOYED_NPD','INDIVIDUAL_ENTREPRENEUR_IP')
    OR form->>'inn' !~ '^[0-9]{12}$' OR form->>'email' !~ '^[^ @]+@[^ @]+[.][^ @]+$'
    OR form->>'phone' !~ '^[+]?[0-9]{10,15}$' OR length(trim(form->>'region'))=0
    OR length(trim(form->>'full_name'))<3 THEN RETURN NULL; END IF;
  SELECT id INTO request FROM lm_contract_requests WHERE partner_id=p.id AND state<>'rejected' FOR UPDATE;
  IF FOUND THEN RETURN request; END IF;
  INSERT INTO lm_contract_requests(partner_id,fields) VALUES(p.id,form) RETURNING id INTO request;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_contract',tg,request,form);
  RETURN request;
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_help(tg bigint, form jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE request uuid;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM partners_lm_temp WHERE tg_user_id=tg AND is_current AND status='ACTIVE_GUEST')
    OR jsonb_typeof(form) IS DISTINCT FROM 'object' OR length(form::text)>4000 THEN RETURN NULL; END IF;
  request:=gen_random_uuid();
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_help',tg,request,form);
  RETURN request;
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_upload_scan(tg bigint, request uuid, scan text, media text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; form jsonb;
BEGIN
  SELECT * INTO p FROM partners_lm_temp WHERE tg_user_id=tg AND is_current FOR UPDATE;
  IF NOT FOUND OR p.status NOT IN ('ACTIVE_GUEST','PENDING_APPROVAL')
    OR media IS NULL OR media NOT IN ('document','photo') OR scan IS NULL OR length(scan) NOT BETWEEN 1 AND 1024
    THEN RETURN false; END IF;
  UPDATE lm_contract_requests SET file_id=scan,media_type=media,state='pending'
    WHERE id=request AND partner_id=p.id AND state IN ('awaiting_scan','changes_requested')
    RETURNING fields INTO form;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE partners_lm_temp SET status='PENDING_APPROVAL' WHERE id=p.id;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('staff_scan',tg,request,
    jsonb_build_object('file_id',scan,'media_type',media,'full_name',form->>'full_name'));
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_decide_contract(request uuid, action text, reason_text text, actor bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; c lm_contract_requests%ROWTYPE; event_kind text;
BEGIN
  IF actor IS NULL OR actor<=0 OR action IS NULL OR action NOT IN ('approve','reject','request_docs')
    OR (action<>'approve' AND (reason_text IS NULL OR length(trim(reason_text)) NOT BETWEEN 1 AND 1000))
    THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_contract_requests r ON r.partner_id=partner.id
    WHERE r.id=request AND partner.is_current FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO c FROM lm_contract_requests WHERE id=request FOR UPDATE;
  IF c.state NOT IN ('awaiting_scan','pending') OR p.status NOT IN ('ACTIVE_GUEST','PENDING_APPROVAL')
    OR (action='approve' AND (c.state<>'pending' OR c.file_id IS NULL)) THEN RETURN false; END IF;
  IF action='approve' THEN
    UPDATE lm_contract_requests SET state='approved',actor_tg=actor WHERE id=request;
    INSERT INTO partners_lm_active(partner_id,contract_id,tg_user_id,full_name,inn,tax_status,region,email,phone_number,contract_scan_file_id)
      VALUES(p.id,request,p.tg_user_id,c.fields->>'full_name',c.fields->>'inn',c.fields->>'tax_status',
        c.fields->>'region',c.fields->>'email',c.fields->>'phone',c.file_id);
    UPDATE partners_lm_temp SET status='CONTRACTED' WHERE id=p.id;
    event_kind:='promo_approved';
  ELSIF action='reject' THEN
    UPDATE lm_contract_requests SET state='rejected',actor_tg=actor,reason=reason_text WHERE id=request;
    UPDATE partners_lm_temp SET status='ACTIVE_GUEST' WHERE id=p.id;
    event_kind:='promo_rejected';
  ELSE
    UPDATE lm_contract_requests SET state='changes_requested',actor_tg=actor,reason=reason_text WHERE id=request;
    event_kind:='promo_docs';
  END IF;
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload)
    VALUES(event_kind,p.tg_user_id,request,jsonb_build_object('reason',reason_text));
  RETURN true;
END $$;
--> statement-breakpoint
-- The function accepts a settlement identity only. All other facts, including the
-- live provider mode and the cash amount, are read from canonical payment tables.
-- A fully refunded verified tariff still earns its original LM commission. A refund
-- on its own cannot establish payment, and repeated delivery cannot pay twice.
CREATE VIEW lm_verified_commission_sources AS
  SELECT s.id payment_id, s.settlement_invitee_user_id resident, 'residency'::text source_kind FROM expert_first_residency_settlements s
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
    AND e.authenticated AND e.verified_at IS NOT NULL AND e.event_kind='settled'
    AND e.status='processed' AND e.result_code='settled'
  JOIN lm_attributions attr ON attr.resident_user_id=s.settlement_invitee_user_id
    AND attr.registered_at<=o.settled_at AND attr.clicked_at<=o.created_at
  WHERE o.status IN ('settled','refunded') AND o.currency='RUB' AND o.cash_minor>0
    AND s.settlement_expert_active AND s.settlement_expert_verified AND s.settlement_abuse_cleared
  UNION ALL
  SELECT w.intent_id,w.user_id,'wave'
  FROM early_bird_payment_successes w
  JOIN early_bird_composite_intents i ON i.id=w.intent_id AND i.user_id=w.user_id
    AND i.provider_mode='live' AND i.pricing_policy='wave1_standard_v1' AND i.grant_id IS NULL
    AND i.subscription_minor>0 AND i.status IN ('settled','refunded')
  JOIN early_bird_verified_bindings b ON b.intent_id=i.id AND b.user_id=i.user_id AND b.provider_object_id=w.provider_object_id
  JOIN lm_attributions a ON a.resident_user_id=w.user_id AND a.registered_at<=w.captured_at AND a.clicked_at<=i.created_at
  WHERE w.disposition='eligible'
  UNION ALL
  SELECT d.id,d.user_id,'deferred'
  FROM early_bird_deferred_invoices d JOIN early_bird_deferred_accounts account
    ON account.id=d.account_id AND account.user_id=d.user_id AND account.policy_version='wave1_standard_v1' AND account.grant_id IS NULL
  JOIN early_bird_deferred_verified_bindings b ON b.invoice_id=d.id AND b.user_id=d.user_id AND b.provider_id=d.provider_id
    AND b.amount_minor=d.amount_minor AND b.evidence_digest=d.evidence_digest
  JOIN lm_attributions a ON a.resident_user_id=d.user_id AND a.registered_at<=d.captured_at AND a.clicked_at<=account.created_at
  WHERE d.stage='subscription' AND d.amount_minor=account.subscription_minor AND d.captured_at IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION lm_accrue(settlement uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; resident uuid; source_type text; available numeric;
BEGIN
  SELECT s.resident,s.source_kind INTO resident,source_type FROM lm_verified_commission_sources s WHERE s.payment_id=settlement;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_attributions a ON a.partner_id=partner.id
    WHERE a.resident_user_id=resident AND partner.is_current
      AND partner.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED') FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO lm_commissions_log(partner_id,resident_user_id,first_settlement_id,wave_intent_id,deferred_invoice_id)
    VALUES(p.id,resident,CASE WHEN source_type='residency' THEN settlement END,
      CASE WHEN source_type='wave' THEN settlement END, CASE WHEN source_type='deferred' THEN settlement END) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT sum(amount) INTO available FROM lm_commissions_log WHERE partner_id=p.id AND payment_status='ACCRUED';
  IF available=10000 THEN
    INSERT INTO lm_events(kind,tg_user_id,request_id,payload) VALUES('promo_threshold',p.tg_user_id,settlement,
      jsonb_build_object('balance',available,'status',p.status));
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION lm_settlement_processed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE settlement uuid;
BEGIN
  SELECT s.id INTO settlement FROM expert_first_residency_settlements s
    JOIN lm_attributions a ON a.resident_user_id=s.settlement_invitee_user_id
    WHERE s.qualifying_order_id=NEW.order_id;
  IF FOUND THEN PERFORM lm_accrue(settlement); END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION lm_settlement_processed() FROM PUBLIC;
CREATE TRIGGER lm_settlement_processed AFTER UPDATE OF status ON expert_residency_provider_event_inbox
  FOR EACH ROW WHEN (NEW.status='processed' AND NEW.authenticated AND NEW.provider='yookassa'
    AND NEW.event_kind='settled' AND NEW.result_code='settled') EXECUTE FUNCTION lm_settlement_processed();
--> statement-breakpoint
-- These hooks are invoked inside the verified settlement transaction, before
-- it commits, and use the same partner row lock as final withdrawal. This also
-- makes composite/deferred accrual independent of worker polling latency.
CREATE FUNCTION lm_wave_settlement_processed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM lm_attributions a WHERE a.resident_user_id=NEW.user_id) THEN
    PERFORM lm_accrue(NEW.id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION lm_wave_settlement_processed() FROM PUBLIC;
CREATE TRIGGER lm_wave_settlement_processed AFTER UPDATE OF status ON early_bird_composite_intents
  FOR EACH ROW WHEN (NEW.status='settled' AND OLD.status IS DISTINCT FROM NEW.status
    AND NEW.pricing_policy='wave1_standard_v1' AND NEW.provider_mode='live')
  EXECUTE FUNCTION lm_wave_settlement_processed();
CREATE TRIGGER lm_deferred_settlement_processed AFTER UPDATE OF captured_at ON early_bird_deferred_invoices
  FOR EACH ROW WHEN (NEW.stage='subscription' AND OLD.captured_at IS NULL AND NEW.captured_at IS NOT NULL)
  EXECUTE FUNCTION lm_wave_settlement_processed();
--> statement-breakpoint
CREATE FUNCTION lm_request_payout(tg bigint, details jsonb, terminate boolean) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; available numeric; request uuid; partner_name text; item record;
BEGIN
  SELECT * INTO p FROM partners_lm_temp WHERE tg_user_id=tg AND is_current FOR UPDATE;
  IF NOT FOUND OR p.status<>'CONTRACTED' OR terminate IS NULL THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM lm_payout_requests WHERE partner_id=p.id AND status='REQUESTED') THEN RETURN NULL; END IF;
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
CREATE FUNCTION lm_mark_paid(request uuid, actor bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; r lm_payout_requests%ROWTYPE; reserved numeric; remaining numeric;
BEGIN
  IF actor IS NULL OR actor<=0 THEN RETURN false; END IF;
  SELECT partner.* INTO p FROM partners_lm_temp partner JOIN lm_payout_requests pay ON pay.partner_id=partner.id
    WHERE pay.request_id=request AND partner.is_current FOR UPDATE OF partner;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO r FROM lm_payout_requests WHERE request_id=request AND status='REQUESTED' FOR UPDATE;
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
-- Polling covers separately isolated Wave-1 settlement and late provider evidence.
-- Settlements already accounted for or belonging to closed partners never take
-- up a batch slot. The unique resident key arbitrates concurrent callers.
CREATE FUNCTION lm_reconcile_commissions(batch_size integer) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE item record; accrued integer:=0;
BEGIN
  FOR item IN SELECT s.payment_id FROM lm_verified_commission_sources s
    JOIN lm_attributions a ON a.resident_user_id=s.resident
    JOIN partners_lm_temp p ON p.id=a.partner_id AND p.is_current AND p.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED')
    WHERE NOT EXISTS(SELECT 1 FROM lm_commissions_log l WHERE l.resident_user_id=s.resident)
    ORDER BY p.id,s.payment_id LIMIT least(greatest(coalesce(batch_size,0),0),100)
  LOOP
    IF lm_accrue(item.payment_id) THEN accrued:=accrued+1; END IF;
  END LOOP;
  RETURN accrued;
END $$;

--> statement-breakpoint
-- Erased obligations remain distinguishable from transfers. Preserve amounts,
-- settlement references and payout dispositions only. With no contact route
-- or bank details outstanding money requires separately authenticated review.
CREATE FUNCTION lm_erase(tg bigint, scope_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p partners_lm_temp%ROWTYPE; subject uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('lm-erasure:'||tg,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('lm-consent:'||tg,0));
  SELECT user_id INTO subject FROM channel_identities WHERE provider='telegram'
    AND external_id=tg::text AND bot_key=scope_key;
  FOR p IN SELECT * FROM partners_lm_temp WHERE tg_user_id=tg AND bot_key=scope_key ORDER BY id FOR UPDATE
  LOOP
    UPDATE lm_payout_requests SET recipient_details_snapshot='{}',
      status=CASE WHEN status='REQUESTED' THEN 'ERASED_REVIEW' ELSE status END WHERE partner_id=p.id;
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
