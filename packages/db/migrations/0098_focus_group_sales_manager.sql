CREATE TABLE focus_group_sales_managers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_key text NOT NULL CHECK (length(bot_key) BETWEEN 1 AND 128),
  telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
  promo_code text NOT NULL UNIQUE DEFAULT
    ('MP_FG_' || upper(replace(gen_random_uuid()::text, '-', ''))),
  archived_at timestamptz,
  consent_given_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bot_key, telegram_user_id)
);
--> statement-breakpoint
CREATE FUNCTION fg_register_sales_manager(scope_key text, tg bigint)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE code text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('fg-manager:' || scope_key || ':' || tg::text, 0));
  IF clock_timestamp() >= timestamptz '2027-01-31 00:00:00+03' THEN RETURN NULL; END IF;
  SELECT CASE WHEN archived_at IS NULL THEN promo_code END INTO code FROM public.focus_group_sales_managers
    WHERE bot_key = scope_key AND telegram_user_id = tg;
  IF FOUND THEN RETURN code; END IF;
  INSERT INTO public.focus_group_sales_managers (bot_key, telegram_user_id)
    VALUES (scope_key, tg) RETURNING promo_code INTO code;
  RETURN code;
END $$;
--> statement-breakpoint
-- Called after resolving a live code owner and reading the guide delivery receipt.
-- An absent owner cannot turn an arbitrary Telegram payload into a referral.
CREATE FUNCTION fg_offer_open(observed_at timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(isfinite(observed_at) AND observed_at < timestamptz '2026-12-26 00:00:00+03',false)
$$;
--> statement-breakpoint
CREATE FUNCTION fg_offer_source(
  observed_at timestamptz, sales_manager_id uuid, lead_manager_id uuid,
  guide_delivered_at timestamptz
) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN NOT public.fg_offer_open(observed_at) THEN NULL
    WHEN sales_manager_id IS NOT NULL THEN 'MANAGER'
    WHEN lead_manager_id IS NOT NULL THEN 'LEAD_MANAGER'
    WHEN isfinite(guide_delivered_at)
      AND observed_at - guide_delivered_at > interval '24 hours' THEN 'SELF_SERVICE'
    ELSE NULL
  END
$$;
--> statement-breakpoint
CREATE TABLE focus_group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_key text NOT NULL CHECK (length(bot_key) BETWEEN 1 AND 128),
  telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
  source_type text NOT NULL,
  sales_manager_id uuid REFERENCES focus_group_sales_managers(id),
  lead_manager_id uuid REFERENCES partners_lm_temp(id),
  source_code text,
  declined_at timestamptz,
  enrollment_closed_at timestamptz,
  campaign_reminder_day date,
  campaign_reminder_attempt_at timestamptz,
  closure_notice_attempt_at timestamptz,
  closure_notice_sent_at timestamptz,
  joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bot_key, telegram_user_id),
  CHECK (
    (source_type = 'MANAGER' AND sales_manager_id IS NOT NULL AND lead_manager_id IS NULL AND source_code IS NOT NULL)
    OR (source_type = 'LEAD_MANAGER' AND sales_manager_id IS NULL AND lead_manager_id IS NOT NULL AND source_code IS NOT NULL)
    OR (source_type = 'SELF_SERVICE' AND sales_manager_id IS NULL AND lead_manager_id IS NULL AND source_code IS NULL)
  )
);
--> statement-breakpoint
CREATE FUNCTION fg_enter_offer(scope_key text, tg bigint, supplied_code text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  manager_id uuid;
  partner_id uuid;
  delivered timestamptz;
  source text;
  entered_at timestamptz;
  owner_code text := supplied_code;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('fg-member:' || scope_key || ':' || tg::text, 0));
  entered_at := clock_timestamp();
  IF NOT public.fg_offer_open(entered_at) THEN RETURN NULL; END IF;
  SELECT CASE WHEN declined_at IS NULL THEN source_type END INTO source FROM public.focus_group_members
    WHERE bot_key = scope_key AND telegram_user_id = tg;
  IF FOUND THEN RETURN source; END IF;
  SELECT id INTO manager_id FROM public.focus_group_sales_managers
    WHERE bot_key = scope_key AND archived_at IS NULL AND promo_code = supplied_code AND telegram_user_id <> tg;
  SELECT id INTO partner_id FROM public.partners_lm_temp
    WHERE bot_key = scope_key AND promo_code = supplied_code AND tg_user_id <> tg
      AND is_current AND status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED');
  SELECT g.delivered_at INTO delivered FROM public.channel_identities c
    JOIN public.expert_promo_guide_work g ON g.user_id = c.user_id AND g.status = 'delivered'
    WHERE c.bot_key = scope_key AND c.provider = 'telegram' AND c.status = 'active'
      AND c.external_id = tg::text AND c.external_chat_id = c.external_id;
  source := public.fg_offer_source(entered_at, manager_id, partner_id, delivered);
  IF source = 'LEAD_MANAGER' THEN
    -- The regular LM ingress owns first-touch and pre-existing registration rules.
    PERFORM public.lm_attribute(tg, supplied_code, scope_key);
    SELECT p.id,p.promo_code INTO partner_id,owner_code FROM public.lm_attributions a
      JOIN public.partners_lm_temp p ON p.id=a.partner_id AND p.is_current
      WHERE a.tg_user_id=tg AND a.bot_key=scope_key AND p.bot_key=scope_key
        AND p.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED');
    IF NOT FOUND THEN source := public.fg_offer_source(entered_at,NULL,NULL,delivered); END IF;
  END IF;
  IF source IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.focus_group_members
    (bot_key, telegram_user_id, source_type, sales_manager_id, lead_manager_id, source_code, joined_at)
    VALUES (scope_key, tg, source, manager_id, partner_id,
            CASE WHEN source <> 'SELF_SERVICE' THEN owner_code END, entered_at);
  RETURN source;
END $$;
--> statement-breakpoint
-- Each row reserves one provider idempotency key before any network request.
CREATE TABLE focus_group_payment_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id uuid NOT NULL REFERENCES focus_group_members(id),
  installment smallint NOT NULL CHECK (installment IN (1, 2)),
  plan text NOT NULL CHECK (plan IN ('full','split')),
  amount_minor bigint NOT NULL,
  currency text NOT NULL DEFAULT 'RUB' CHECK (currency = 'RUB'),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  payer_user_id uuid REFERENCES users(id),
  provider_payment_id text UNIQUE,
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0),
  attempt_key uuid,
  CONSTRAINT fg_attempt_key_check CHECK ((attempt=1) = (attempt_key IS NULL)),
  captured_at timestamptz CHECK (isfinite(captured_at)),
  UNIQUE (member_id, installment),
  CHECK (captured_at IS NULL OR provider_payment_id IS NOT NULL),
  CHECK ((plan = 'full' AND installment = 1 AND amount_minor = 4800000)
      OR (plan = 'split' AND amount_minor = 2500000))
);
--> statement-breakpoint
CREATE TABLE focus_group_refunds (
  provider_refund_id text PRIMARY KEY CHECK (provider_refund_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  intent_id uuid NOT NULL REFERENCES focus_group_payment_intents(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  provider_created_at timestamptz NOT NULL CHECK (isfinite(provider_created_at))
);
CREATE INDEX focus_group_refund_intent ON focus_group_refunds(intent_id);
CREATE FUNCTION fg_payment_retains_value(intent uuid, amount bigint)
RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT amount > coalesce(sum(r.amount_minor),0) FROM public.focus_group_refunds r WHERE r.intent_id=intent
$$;
--> statement-breakpoint
CREATE FUNCTION fg_second_deadline(first_capture timestamptz)
RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT least(first_capture + interval '504 hours',
    timestamptz '2027-01-26 00:00:00+03' - interval '1 microsecond')
$$;
--> statement-breakpoint
CREATE FUNCTION fg_reserve_payment(scope_key text, tg bigint, selected_plan text, part smallint)
RETURNS public.focus_group_payment_intents
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  participant uuid;
  prior public.focus_group_payment_intents%ROWTYPE;
  intent public.focus_group_payment_intents%ROWTYPE;
  deadline timestamptz;
BEGIN
  IF selected_plan IS NULL OR selected_plan NOT IN ('full','split')
    OR part IS NULL OR part NOT IN (1,2) OR (part = 2 AND selected_plan <> 'split')
    THEN RAISE EXCEPTION 'fg_payment_selection_invalid'; END IF;
  SELECT id INTO participant FROM public.focus_group_members
    WHERE bot_key = scope_key AND telegram_user_id = tg AND declined_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fg_member_required'; END IF;
  IF part = 1 THEN
    deadline := timestamptz '2026-12-26 00:00:00+03' - interval '1 microsecond';
  ELSE
    SELECT * INTO prior FROM public.focus_group_payment_intents
      WHERE member_id = participant AND installment = 1 AND plan = 'split' AND captured_at <= expires_at
        AND public.fg_payment_retains_value(id,amount_minor);
    IF NOT FOUND THEN RAISE EXCEPTION 'fg_first_installment_required'; END IF;
    deadline := public.fg_second_deadline(prior.captured_at);
  END IF;
  IF clock_timestamp() > deadline THEN RAISE EXCEPTION 'fg_payment_window_closed'; END IF;
  SELECT * INTO intent FROM public.focus_group_payment_intents
    WHERE member_id = participant AND installment = part;
  IF FOUND THEN
    IF intent.plan <> selected_plan THEN RAISE EXCEPTION 'fg_payment_plan_conflict'; END IF;
    RETURN intent;
  END IF;
  INSERT INTO public.focus_group_payment_intents(member_id,installment,plan,amount_minor,expires_at)
    VALUES (participant,part,selected_plan,CASE selected_plan WHEN 'full' THEN 4800000 ELSE 2500000 END,deadline)
    RETURNING * INTO intent;
  RETURN intent;
END $$;
--> statement-breakpoint
-- One completed order per referred member, using in-window provider captures.
CREATE VIEW focus_group_sales_commissions AS
SELECT m.sales_manager_id, m.id AS member_id,
       sum(p.amount_minor)::bigint / 4 AS commission_minor,
       max(p.captured_at) AS earned_at
FROM focus_group_members m
JOIN focus_group_payment_intents p ON p.member_id = m.id
WHERE m.source_type = 'MANAGER' AND p.captured_at <= p.expires_at
  AND public.fg_payment_retains_value(p.id,p.amount_minor)
GROUP BY m.sales_manager_id, m.id, p.plan
HAVING (p.plan = 'full' AND count(*) = 1)
    OR (p.plan = 'split' AND count(*) = 2);
--> statement-breakpoint
CREATE TABLE focus_group_onboarding_requests (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id),
  requested_by bigint NOT NULL CHECK (requested_by > 0),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_attempt_at timestamptz,
  delivered_at timestamptz
);
--> statement-breakpoint
CREATE FUNCTION fg_installments_current(member uuid, observed_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.focus_group_payment_intents first_payment
    WHERE first_payment.member_id=member AND first_payment.installment=1
      AND first_payment.captured_at<=first_payment.expires_at
      AND first_payment.amount_minor > (SELECT coalesce(sum(r.amount_minor),0) FROM public.focus_group_refunds r WHERE r.intent_id=first_payment.id)
      AND (first_payment.plan='full' OR observed_at<=public.fg_second_deadline(first_payment.captured_at)
        OR EXISTS (SELECT 1 FROM public.focus_group_payment_intents second_payment
          WHERE second_payment.member_id=member AND second_payment.installment=2
            AND second_payment.captured_at<=second_payment.expires_at
            AND second_payment.amount_minor > (SELECT coalesce(sum(r.amount_minor),0) FROM public.focus_group_refunds r WHERE r.intent_id=second_payment.id)))
  )
$$;
--> statement-breakpoint
CREATE FUNCTION fg_request_onboarding(scope_key text, tg bigint, actor bigint)
RETURNS boolean LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  WITH eligible AS (
    SELECT m.id, u.id AS user_id FROM public.focus_group_members m
    JOIN public.focus_group_payment_intents first_payment
      ON first_payment.member_id = m.id AND first_payment.installment = 1
    JOIN public.channel_identities c ON c.bot_key = m.bot_key AND c.provider = 'telegram'
      AND c.status = 'active' AND c.external_id = tg::text AND c.external_chat_id = c.external_id
    JOIN public.users u ON u.id = c.user_id AND u.active
    WHERE m.bot_key = scope_key AND m.telegram_user_id = tg
      AND public.fg_installments_current(m.id,now())
  ), inserted AS (
    INSERT INTO public.expert_onboarding_applications(user_id)
    SELECT e.user_id FROM eligible e WHERE NOT EXISTS (
      SELECT 1 FROM public.expert_onboarding_applications old WHERE old.user_id=e.user_id
    )
    ON CONFLICT (user_id) WHERE verification_status <> 'rejected' DO NOTHING
    RETURNING user_id
  ), application AS (
    SELECT user_id FROM inserted
    UNION ALL
    SELECT a.user_id FROM eligible e JOIN public.expert_onboarding_applications a USING(user_id)
    WHERE a.verification_status IN ('pending','approved')
      AND a.archived_at IS NULL AND a.archive_until_date IS NULL
  ), queued AS (
    INSERT INTO public.focus_group_onboarding_requests(member_id, requested_by)
    SELECT e.id, actor FROM eligible e JOIN application a USING(user_id)
    ON CONFLICT (member_id) DO NOTHING RETURNING member_id
  )
  SELECT EXISTS (SELECT 1 FROM application)
$$;
--> statement-breakpoint
-- Resolve FG interview entitlement using the promo bot's active private identity.
-- The recorded staff request and a timely first capture are both required.
CREATE FUNCTION fg_has_interview_access(subject uuid, scope_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    JOIN public.channel_identities c ON c.user_id = u.id
      AND c.provider = 'telegram' AND c.status = 'active' AND c.bot_key = scope_key
      AND c.external_chat_id = c.external_id
    JOIN public.focus_group_members m ON m.bot_key = c.bot_key
      AND m.telegram_user_id::text = c.external_id
    JOIN public.focus_group_onboarding_requests r ON r.member_id = m.id
    JOIN public.focus_group_payment_intents first_payment ON first_payment.member_id = m.id
      AND first_payment.installment = 1 AND public.fg_installments_current(m.id,now())
    WHERE u.active AND u.id = subject
  )
$$;
--> statement-breakpoint
-- Bind the object returned by the authenticated checkout operation before settlement.
CREATE FUNCTION fg_bind_provider_payment(intent_id uuid, payment_id text, expected_attempt integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF payment_id IS NULL OR payment_id !~ '^[A-Za-z0-9_-]{1,64}$' THEN
    RAISE EXCEPTION 'fg_provider_id_invalid';
  END IF;
  UPDATE public.focus_group_payment_intents SET provider_payment_id = payment_id
    WHERE id = intent_id AND attempt=expected_attempt AND (provider_payment_id IS NULL OR provider_payment_id = payment_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'fg_provider_binding_conflict'; END IF;
END $$;
REVOKE ALL ON FUNCTION fg_bind_provider_payment(uuid,text,integer) FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE focus_group_chat_invites (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id),
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_attempt_at timestamptz,
  delivered_at timestamptz
);
--> statement-breakpoint
-- The provider reader supplies the authenticated object's amount, currency and capture time.
-- Keep late captures for reconciliation; interview access and commission exclude them.
CREATE FUNCTION fg_record_provider_capture(intent_id uuid, payment_id text, observed_minor bigint,
  observed_currency text, captured timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF captured IS NULL OR NOT isfinite(captured) OR captured > clock_timestamp() THEN
    RAISE EXCEPTION 'fg_capture_time_invalid';
  END IF;
  PERFORM 1 FROM public.focus_group_members WHERE id=(SELECT member_id FROM public.focus_group_payment_intents WHERE id=intent_id) FOR NO KEY UPDATE;
  UPDATE public.focus_group_payment_intents SET captured_at = captured
    WHERE id = intent_id AND provider_payment_id = payment_id
      AND amount_minor = observed_minor AND currency = observed_currency
      AND (captured_at IS NULL OR captured_at = captured);
  IF NOT FOUND THEN RAISE EXCEPTION 'fg_capture_mismatch'; END IF;
  INSERT INTO public.focus_group_chat_invites(member_id)
    SELECT member_id FROM public.focus_group_payment_intents
    WHERE id = intent_id AND installment = 1 AND captured_at <= expires_at
    ON CONFLICT (member_id) DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION fg_record_provider_capture(uuid,text,bigint,text,timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- Resolve the private Telegram identity on the server and pin the payer before checkout.
CREATE FUNCTION fg_bind_checkout_payer(intent_id uuid, scope_key text, tg bigint)
RETURNS uuid LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.focus_group_payment_intents p SET payer_user_id = u.id
  FROM public.focus_group_members m
  JOIN public.channel_identities c ON c.bot_key = m.bot_key AND c.provider = 'telegram'
    AND c.external_id = m.telegram_user_id::text AND c.external_chat_id = c.external_id
    AND c.status = 'active'
  JOIN public.users u ON u.id = c.user_id AND u.active
  WHERE p.id = intent_id AND p.member_id = m.id AND m.bot_key = scope_key
    AND m.telegram_user_id = tg AND (p.payer_user_id IS NULL OR p.payer_user_id = u.id)
  RETURNING p.payer_user_id
$$;
REVOKE ALL ON FUNCTION fg_bind_checkout_payer(uuid,text,bigint) FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE focus_group_payout_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sales_manager_id uuid NOT NULL REFERENCES focus_group_sales_managers(id),
  manager_notice_at timestamptz,
  manager_attempt_at timestamptz,
  staff_notice_at timestamptz,
  staff_attempt_at timestamptz,
  invalidation_record jsonb,
  state text NOT NULL DEFAULT 'READY_FOR_PAYOUT' CHECK (state IN ('READY_FOR_PAYOUT','DEFERRED','PAID_TO_MANAGER','INVALIDATED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX focus_group_one_open_payout ON focus_group_payout_batches(sales_manager_id)
  WHERE state IN ('READY_FOR_PAYOUT','DEFERRED');
CREATE TABLE focus_group_payout_items (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id),
  batch_id uuid NOT NULL REFERENCES focus_group_payout_batches(id),
  commission_minor bigint NOT NULL CHECK (commission_minor IN (1200000,1250000))
);
CREATE INDEX focus_group_payout_items_batch ON focus_group_payout_items(batch_id);
--> statement-breakpoint
CREATE FUNCTION fg_prepare_manager_payout(manager uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE batch uuid; orders integer;
BEGIN
  PERFORM 1 FROM public.focus_group_sales_managers WHERE id = manager FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT id INTO batch FROM public.focus_group_payout_batches
    WHERE sales_manager_id = manager AND state IN ('READY_FOR_PAYOUT','DEFERRED');
  IF FOUND THEN RETURN batch; END IF;
  INSERT INTO public.focus_group_payout_batches(sales_manager_id) VALUES(manager) RETURNING id INTO batch;
  INSERT INTO public.focus_group_payout_items(member_id,batch_id,commission_minor)
    SELECT c.member_id,batch,c.commission_minor FROM public.focus_group_sales_commissions c
    WHERE c.sales_manager_id = manager AND NOT EXISTS (
      SELECT 1 FROM public.focus_group_payout_items used WHERE used.member_id = c.member_id
    );
  GET DIAGNOSTICS orders = ROW_COUNT;
  IF orders < 5 THEN
    DELETE FROM public.focus_group_payout_items WHERE batch_id = batch;
    DELETE FROM public.focus_group_payout_batches WHERE id = batch;
    RETURN NULL;
  END IF;
  RETURN batch;
END $$;
REVOKE ALL ON FUNCTION fg_prepare_manager_payout(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE focus_group_payout_runs (
  bot_key text NOT NULL,
  business_date date NOT NULL,
  PRIMARY KEY (bot_key, business_date)
);
CREATE FUNCTION fg_run_daily_payouts(scope_key text) RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE manager uuid; prepared integer := 0;
BEGIN
  INSERT INTO public.focus_group_payout_runs(bot_key,business_date)
    VALUES(scope_key,(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 0; END IF;
  FOR manager IN
    SELECT c.sales_manager_id FROM public.focus_group_sales_commissions c
    JOIN public.focus_group_sales_managers m ON m.id=c.sales_manager_id
    WHERE m.bot_key=scope_key AND NOT EXISTS (
      SELECT 1 FROM public.focus_group_payout_items i WHERE i.member_id=c.member_id
    ) AND NOT EXISTS (
      SELECT 1 FROM public.focus_group_payout_batches b WHERE b.sales_manager_id=m.id AND b.state IN ('READY_FOR_PAYOUT','DEFERRED')
    )
    GROUP BY c.sales_manager_id HAVING count(*) >= 5 ORDER BY c.sales_manager_id
  LOOP
    IF public.fg_prepare_manager_payout(manager) IS NOT NULL THEN prepared := prepared + 1; END IF;
  END LOOP;
  RETURN prepared;
END $$;
REVOKE ALL ON FUNCTION fg_run_daily_payouts(text) FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE focus_group_payout_decisions (
  batch_id uuid NOT NULL REFERENCES focus_group_payout_batches(id),
  action text NOT NULL CHECK (action IN ('defer','paid')),
  actor_tg bigint NOT NULL CHECK (actor_tg > 0),
  reason text,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(batch_id,action),
  CHECK ((action='paid' AND reason IS NULL) OR
    (action='defer' AND reason IS NOT NULL AND length(trim(reason)) BETWEEN 1 AND 500))
);
CREATE FUNCTION fg_decide_payout(scope_key text, batch uuid, action_name text, actor bigint, explanation text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE current_state text;
BEGIN
  IF actor IS NULL OR actor <= 0 OR action_name IS NULL OR action_name NOT IN ('defer','paid') THEN RETURN false; END IF;
  IF action_name='defer' AND (explanation IS NULL OR length(trim(explanation)) NOT BETWEEN 1 AND 500) THEN RETURN false; END IF;
  IF action_name='paid' AND explanation IS NOT NULL THEN RETURN false; END IF;
  SELECT b.state INTO current_state FROM public.focus_group_payout_batches b
    JOIN public.focus_group_sales_managers m ON m.id=b.sales_manager_id
    WHERE b.id=batch AND m.bot_key=scope_key FOR UPDATE OF b;
  IF NOT FOUND OR current_state NOT IN ('READY_FOR_PAYOUT','DEFERRED')
    OR (action_name='defer' AND current_state <> 'READY_FOR_PAYOUT') THEN RETURN false; END IF;
  INSERT INTO public.focus_group_payout_decisions(batch_id,action,actor_tg,reason)
    VALUES(batch,action_name,actor,trim(explanation));
  UPDATE public.focus_group_payout_batches
    SET state=CASE action_name WHEN 'paid' THEN 'PAID_TO_MANAGER' ELSE 'DEFERRED' END WHERE id=batch;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION fg_decide_payout(text,uuid,text,bigint,text) FROM PUBLIC;
--> statement-breakpoint
-- Deferred and ready batches still count toward the outstanding balance.
CREATE VIEW focus_group_outstanding_commissions AS
SELECT c.* FROM focus_group_sales_commissions c
WHERE NOT EXISTS (
  SELECT 1 FROM focus_group_payout_items i
  JOIN focus_group_payout_batches b ON b.id = i.batch_id
  WHERE i.member_id = c.member_id AND b.state = 'PAID_TO_MANAGER'
);
--> statement-breakpoint
ALTER TABLE lm_commissions_log DROP CONSTRAINT lm_commissions_log_check,
  ADD COLUMN focus_group_payment_id uuid UNIQUE REFERENCES focus_group_payment_intents(id),
  ADD CONSTRAINT lm_commission_one_payment CHECK (
    num_nonnulls(first_settlement_id,wave_intent_id,deferred_invoice_id,focus_group_payment_id)=1
  );
CREATE FUNCTION fg_accrue_lead_manager() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.captured_at IS NULL OR NEW.captured_at > NEW.expires_at OR NEW.payer_user_id IS NULL
    OR (NEW.plan='split' AND NEW.installment=1) THEN RETURN NULL; END IF;
  INSERT INTO public.lm_commissions_log(partner_id,resident_user_id,focus_group_payment_id,confirmed_payment_at)
    SELECT p.id,NEW.payer_user_id,NEW.id,NEW.captured_at FROM public.focus_group_members m
    JOIN public.partners_lm_temp p ON p.id=m.lead_manager_id AND p.bot_key=m.bot_key
      AND p.is_current AND p.status IN ('ACTIVE_GUEST','PENDING_APPROVAL','CONTRACTED')
    JOIN public.lm_attributions a ON a.partner_id=p.id AND a.tg_user_id=m.telegram_user_id AND a.bot_key=m.bot_key
      AND a.resident_user_id=NEW.payer_user_id
    WHERE m.id=NEW.member_id AND m.source_type='LEAD_MANAGER'
      AND (NEW.plan='full' OR EXISTS (
        SELECT 1 FROM public.focus_group_payment_intents first_payment
        WHERE first_payment.member_id=m.id AND first_payment.installment=1 AND first_payment.plan='split'
          AND first_payment.payer_user_id=NEW.payer_user_id AND first_payment.captured_at<=first_payment.expires_at
          AND public.fg_payment_retains_value(first_payment.id,first_payment.amount_minor)
      ))
    ON CONFLICT (resident_user_id) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER fg_lead_manager_on_capture AFTER UPDATE OF captured_at ON focus_group_payment_intents
  FOR EACH ROW EXECUTE FUNCTION fg_accrue_lead_manager();
--> statement-breakpoint
CREATE FUNCTION fg_record_provider_refund(payment_id text, refund_id text, minor bigint, effective timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE intent public.focus_group_payment_intents%ROWTYPE; refunded bigint; total bigint; last_refund timestamptz;
  manager uuid; open_batch uuid;
BEGIN
  SELECT * INTO STRICT intent FROM public.focus_group_payment_intents WHERE provider_payment_id=payment_id;
  PERFORM 1 FROM public.focus_group_members WHERE id=intent.member_id FOR NO KEY UPDATE;
  IF intent.captured_at IS NULL OR minor IS NULL OR minor<=0 OR effective IS NULL OR NOT isfinite(effective)
    OR effective<intent.captured_at OR effective>clock_timestamp() THEN RAISE EXCEPTION 'fg_refund_invalid'; END IF;
  -- Serialize with batch preparation first, then with the staff decision on that batch.
  SELECT sm.id INTO manager FROM public.focus_group_sales_managers sm
    JOIN public.focus_group_members m ON m.sales_manager_id=sm.id
    WHERE m.id=intent.member_id FOR UPDATE OF sm;
  IF manager IS NOT NULL THEN
    SELECT b.id INTO open_batch FROM public.focus_group_payout_batches b
      JOIN public.focus_group_payout_items i ON i.batch_id=b.id
      WHERE i.member_id=intent.member_id AND b.state IN ('READY_FOR_PAYOUT','DEFERRED')
      FOR UPDATE OF b;
  END IF;
  INSERT INTO public.focus_group_refunds VALUES(refund_id,intent.id,minor,effective) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.focus_group_refunds r WHERE r.provider_refund_id=refund_id
    AND r.intent_id=intent.id AND r.amount_minor=minor AND r.provider_created_at=effective)
    THEN RAISE EXCEPTION 'fg_refund_conflict'; END IF;
  IF (SELECT sum(amount_minor) FROM public.focus_group_refunds WHERE intent_id=intent.id)>intent.amount_minor
    THEN RAISE EXCEPTION 'fg_excess_refund'; END IF;
  IF open_batch IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.focus_group_sales_commissions c WHERE c.member_id=intent.member_id
  ) THEN
    -- Keep the old UUID and staff decisions for audit. Its buttons can never approve a new batch.
    UPDATE public.focus_group_payout_batches SET state='INVALIDATED',
      invalidation_record=jsonb_build_object('refund_id',refund_id,'invalidated_at',clock_timestamp(),
        'items',(SELECT jsonb_agg(jsonb_build_object('member_id',i.member_id,
          'commission_minor',i.commission_minor) ORDER BY i.member_id)
          FROM public.focus_group_payout_items i WHERE i.batch_id=open_batch))
      WHERE id=open_batch;
    DELETE FROM public.focus_group_payout_items WHERE batch_id=open_batch;
    PERFORM public.fg_prepare_manager_payout(manager);
  END IF;
  SELECT sum(r.amount_minor), max(r.provider_created_at) INTO refunded,last_refund
    FROM public.focus_group_refunds r JOIN public.focus_group_payment_intents p ON p.id=r.intent_id
    WHERE p.member_id=intent.member_id;
  total := CASE intent.plan WHEN 'full' THEN 4800000 ELSE 5000000 END;
  IF refunded=total THEN
    UPDATE public.lm_commissions_log l SET refunded_at=last_refund
      FROM public.focus_group_payment_intents p WHERE p.member_id=intent.member_id AND l.focus_group_payment_id=p.id
      AND l.refunded_at IS NULL AND last_refund>=l.confirmed_payment_at
      AND last_refund<l.confirmed_payment_at+interval '720 hours';
  END IF;
END $$;
REVOKE ALL ON FUNCTION fg_record_provider_refund(text,text,bigint,timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE VIEW focus_group_pending_installments AS
SELECT m.id AS member_id,m.bot_key,m.telegram_user_id,sm.telegram_user_id AS manager_chat_id,fg_second_deadline(p.captured_at) AS deadline
FROM focus_group_members m JOIN focus_group_payment_intents p ON p.member_id=m.id
LEFT JOIN focus_group_sales_managers sm ON sm.id=m.sales_manager_id AND sm.bot_key=m.bot_key
WHERE p.plan='split' AND p.installment=1 AND p.captured_at<=p.expires_at
  AND NOT EXISTS (SELECT 1 FROM focus_group_payment_intents second_payment
    WHERE second_payment.member_id=m.id AND second_payment.installment=2 AND second_payment.captured_at IS NOT NULL)
  AND p.amount_minor > (SELECT coalesce(sum(r.amount_minor),0) FROM focus_group_refunds r WHERE r.intent_id=p.id);
-- -1 identifies the one-time overdue notice even when the worker resumes days later.
CREATE FUNCTION fg_reminder_stage(deadline timestamptz, observed_at timestamptz)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN observed_at > deadline THEN -1 ELSE
    (deadline AT TIME ZONE 'Europe/Moscow')::date - (observed_at AT TIME ZONE 'Europe/Moscow')::date END
$$;
CREATE TABLE focus_group_installment_reminders (
  member_id uuid NOT NULL REFERENCES focus_group_members(id),
  days_before smallint NOT NULL CHECK (days_before IN (-1,1,7)),
  recipient text NOT NULL CHECK (recipient IN ('participant','staff')),
  last_attempt_at timestamptz,
  delivered_at timestamptz,
  PRIMARY KEY(member_id,days_before,recipient)
);
CREATE FUNCTION fg_queue_installment_reminders(scope_key text, observed_at timestamptz)
RETURNS bigint LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  WITH due AS (
    SELECT member_id, public.fg_reminder_stage(deadline,observed_at) AS days_before
    FROM public.focus_group_pending_installments WHERE bot_key=scope_key
  ), added AS (
    INSERT INTO public.focus_group_installment_reminders(member_id,days_before,recipient)
    SELECT member_id,days_before,recipient FROM due CROSS JOIN (VALUES('participant'),('staff')) targets(recipient)
    WHERE days_before IN (-1,1,7) ON CONFLICT DO NOTHING RETURNING 1
  ) SELECT count(*) FROM added
$$;
--> statement-breakpoint
CREATE TABLE focus_group_sale_notices (
  intent_id uuid PRIMARY KEY REFERENCES focus_group_payment_intents(id),
  last_attempt_at timestamptz,
  delivered_at timestamptz
);
CREATE FUNCTION fg_sale_notice_eligible(payment uuid)
RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.focus_group_payment_intents p
    WHERE p.id=payment AND p.captured_at<=p.expires_at AND public.fg_payment_retains_value(p.id,p.amount_minor)
      AND (p.installment=1 OR EXISTS (SELECT 1 FROM public.focus_group_payment_intents first_payment
        WHERE first_payment.member_id=p.member_id AND first_payment.installment=1 AND first_payment.plan='split'
          AND first_payment.captured_at<=first_payment.expires_at
          AND public.fg_payment_retains_value(first_payment.id,first_payment.amount_minor))))
$$;
--> statement-breakpoint
CREATE FUNCTION fg_queue_sale_notice() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.focus_group_sale_notices(intent_id)
    SELECT NEW.id FROM public.focus_group_members m WHERE m.id=NEW.member_id
      AND public.fg_sale_notice_eligible(NEW.id) AND (m.source_type='MANAGER'
        OR (m.source_type='SELF_SERVICE' AND (NEW.plan='full' OR NEW.installment=2)))
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER fg_sale_notice_on_capture AFTER UPDATE OF captured_at ON focus_group_payment_intents
  FOR EACH ROW EXECUTE FUNCTION fg_queue_sale_notice();

--> statement-breakpoint
CREATE FUNCTION fg_decline_offer(scope_key text, tg bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE member uuid;
BEGIN
  SELECT id INTO member FROM public.focus_group_members
    WHERE bot_key=scope_key AND telegram_user_id=tg FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.focus_group_payment_intents
    WHERE member_id=member AND captured_at IS NOT NULL) THEN RETURN false; END IF;
  UPDATE public.focus_group_members SET declined_at=coalesce(declined_at,clock_timestamp()) WHERE id=member;
  INSERT INTO public.expert_promo_funnel_state(user_id,status)
    SELECT user_id,'WAITING_FOR_LAUNCH' FROM public.channel_identities
    WHERE bot_key=scope_key AND provider='telegram' AND status='active'
      AND external_id=tg::text AND external_chat_id=external_id
    ON CONFLICT(user_id) DO UPDATE SET status='WAITING_FOR_LAUNCH',last_interaction_at=clock_timestamp()
      WHERE expert_promo_funnel_state.status<>'WAITING_FOR_LAUNCH';
  RETURN true;
END $$;

--> statement-breakpoint
CREATE FUNCTION fg_close_enrollment(scope_key text, observed_at timestamptz)
RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE candidate record; closed integer := 0;
BEGIN
  IF observed_at IS NULL OR observed_at < timestamptz '2026-12-26 00:00:00+03' THEN RETURN 0; END IF;
  FOR candidate IN SELECT m.id,m.telegram_user_id FROM public.focus_group_members m
    WHERE m.bot_key=scope_key AND m.declined_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.focus_group_payment_intents p WHERE p.member_id=m.id AND p.captured_at IS NOT NULL)
    ORDER BY m.id LIMIT 100 FOR UPDATE OF m SKIP LOCKED
  LOOP
    IF public.fg_decline_offer(scope_key,candidate.telegram_user_id) THEN
      UPDATE public.focus_group_members SET enrollment_closed_at=observed_at WHERE id=candidate.id;
      closed := closed+1;
    END IF;
  END LOOP;
  RETURN closed;
END $$;

--> statement-breakpoint
CREATE FUNCTION fg_campaign_reminders(scope_key text, observed_at timestamptz)
RETURNS TABLE(member_id uuid, campaign_day date, second_due boolean, first_plan text)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT m.id, d.today, due.member_id IS NOT NULL, first_payment.plan
  FROM public.focus_group_members m
  CROSS JOIN (SELECT (observed_at AT TIME ZONE 'Europe/Moscow')::date AS today) d
  LEFT JOIN public.focus_group_payment_intents first_payment
    ON first_payment.member_id=m.id AND first_payment.installment=1
  LEFT JOIN public.focus_group_pending_installments due ON due.member_id=m.id
  WHERE m.bot_key=scope_key AND m.declined_at IS NULL
    AND d.today IN (date '2026-12-20',date '2026-12-23',date '2026-12-25')
    AND m.campaign_reminder_day IS DISTINCT FROM d.today
    AND (first_payment.captured_at IS NULL OR due.deadline>=observed_at)
$$;

--> statement-breakpoint
CREATE FUNCTION fg_archive_sales_managers(scope_key text, observed_at timestamptz)
RETURNS bigint LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  WITH archived AS (
    UPDATE public.focus_group_sales_managers SET archived_at=observed_at
    WHERE bot_key=scope_key AND archived_at IS NULL AND isfinite(observed_at)
      AND observed_at>=timestamptz '2027-01-31 00:00:00+03'
    RETURNING 1
  ) SELECT count(*) FROM archived
$$;
