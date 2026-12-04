CREATE TABLE focus_group_quota_categories (
  bot_key text NOT NULL,
  category text NOT NULL CHECK (length(category) BETWEEN 1 AND 64 AND category=btrim(category)),
  capacity integer NOT NULL CHECK (capacity BETWEEN 10 AND 15),
  configured_by bigint NOT NULL CHECK (configured_by>0),
  PRIMARY KEY (bot_key,category)
);
--> statement-breakpoint
CREATE TABLE focus_group_quota_assignments (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id),
  bot_key text NOT NULL,
  category text NOT NULL,
  assigned_by bigint NOT NULL CHECK (assigned_by>0),
  held_until timestamptz,
  annulled_at timestamptz,
  refunded_at timestamptz,
  dispatched_at timestamptz,
  FOREIGN KEY (bot_key,category) REFERENCES focus_group_quota_categories(bot_key,category)
);
--> statement-breakpoint
CREATE INDEX fg_quota_assignments_category_idx ON focus_group_quota_assignments(bot_key,category);
--> statement-breakpoint
-- An old checkout may already have reached the provider even before binding its ID.
-- Refuse new sales within that bot until staff classify those historic commitments.
CREATE TABLE focus_group_quota_legacy (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id)
);
--> statement-breakpoint
INSERT INTO focus_group_quota_legacy SELECT member_id FROM focus_group_payment_intents WHERE installment=1;
--> statement-breakpoint
CREATE FUNCTION fg_set_quota(scope text, label text, seats integer, actor bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF seats NOT BETWEEN 10 AND 15 OR length(label) NOT BETWEEN 1 AND 64 OR label<>btrim(label) THEN RETURN false; END IF;
  INSERT INTO public.focus_group_quota_categories VALUES(scope,label,seats,actor) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM public.focus_group_quota_categories WHERE bot_key=scope AND category=label FOR UPDATE;
  IF (SELECT count(*) FROM public.focus_group_quota_assignments WHERE bot_key=scope AND category=label
    AND (dispatched_at IS NOT NULL OR held_until>clock_timestamp()))>seats THEN RETURN false; END IF;
  UPDATE public.focus_group_quota_categories SET capacity=seats,configured_by=actor WHERE bot_key=scope AND category=label;
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION fg_assign_quota(scope text,tg bigint,label text,actor bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE target uuid; seats integer; legacy boolean;
BEGIN
  SELECT id INTO target FROM public.focus_group_members WHERE bot_key=scope AND telegram_user_id=tg FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT capacity INTO seats FROM public.focus_group_quota_categories WHERE bot_key=scope AND category=label FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT EXISTS(SELECT 1 FROM public.focus_group_quota_legacy WHERE member_id=target) INTO legacy;
  IF legacy AND (SELECT count(*) FROM public.focus_group_quota_assignments WHERE bot_key=scope AND category=label
    AND (dispatched_at IS NOT NULL OR held_until>clock_timestamp()))>=seats THEN RETURN false; END IF;
  INSERT INTO public.focus_group_quota_assignments(member_id,bot_key,category,assigned_by,dispatched_at)
    VALUES(target,scope,label,actor,CASE WHEN legacy THEN '-infinity'::timestamptz END)
    ON CONFLICT(member_id) DO UPDATE SET category=excluded.category,assigned_by=excluded.assigned_by
    WHERE focus_group_quota_assignments.category=excluded.category OR
      (focus_group_quota_assignments.dispatched_at IS NULL AND (focus_group_quota_assignments.held_until IS NULL OR focus_group_quota_assignments.held_until<=clock_timestamp()));
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public.focus_group_quota_legacy WHERE member_id=target;
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION fg_first_enrollment_deadline() RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT timestamptz '2026-12-26 00:00:00+03' - interval '1 microsecond'
$$;
--> statement-breakpoint
CREATE FUNCTION fg_reserve_payment_terms(scope_key text, tg bigint, selected_plan text, part smallint)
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
    deadline := public.fg_first_enrollment_deadline();
  ELSE
    SELECT * INTO prior FROM public.focus_group_payment_intents
      WHERE member_id = participant AND installment = 1 AND plan = 'split' AND captured_at <= expires_at
        AND public.fg_payment_retains_value(id,amount_minor);
    IF NOT FOUND THEN RAISE EXCEPTION 'fg_first_installment_required'; END IF;
    deadline := public.fg_second_deadline(prior.captured_at) + interval '72 hours';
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
REVOKE ALL ON FUNCTION fg_reserve_payment_terms(text,bigint,text,smallint) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION fg_reserve_quota_payment(scope_key text,tg bigint,selected_plan text,part smallint)
RETURNS public.focus_group_payment_intents LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE intent public.focus_group_payment_intents; assignment public.focus_group_quota_assignments; seats integer;
BEGIN
  intent:=public.fg_reserve_payment_terms(scope_key,tg,selected_plan,part);
  SELECT * INTO assignment FROM public.focus_group_quota_assignments WHERE member_id=intent.member_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'fg_category_required'; END IF;
  IF assignment.annulled_at IS NOT NULL OR assignment.refunded_at IS NOT NULL THEN RAISE EXCEPTION 'fg_payment_window_closed'; END IF;
  IF part=2 OR assignment.dispatched_at IS NOT NULL THEN RETURN intent; END IF;
  SELECT capacity INTO STRICT seats FROM public.focus_group_quota_categories WHERE bot_key=scope_key AND category=assignment.category FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.focus_group_quota_legacy l JOIN public.focus_group_members m ON m.id=l.member_id WHERE m.bot_key=scope_key)
    THEN RAISE EXCEPTION 'fg_quota_reconciliation'; END IF;
  IF assignment.held_until>clock_timestamp() THEN RETURN intent; END IF;
  IF (SELECT count(*) FROM public.focus_group_quota_assignments WHERE bot_key=scope_key AND category=assignment.category
      AND (dispatched_at IS NOT NULL OR held_until>clock_timestamp()))>=seats THEN RAISE EXCEPTION 'fg_category_full'; END IF;
  UPDATE public.focus_group_quota_assignments SET held_until=least(intent.expires_at,clock_timestamp()+interval '15 minutes') WHERE member_id=intent.member_id;
  RETURN intent;
END $$;
--> statement-breakpoint
CREATE FUNCTION fg_begin_dispatch(intent_id uuid,expected_attempt integer)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE intent public.focus_group_payment_intents; assignment public.focus_group_quota_assignments;
BEGIN
  PERFORM 1 FROM public.focus_group_members WHERE id=(SELECT member_id FROM public.focus_group_payment_intents WHERE id=intent_id) FOR NO KEY UPDATE;
  SELECT * INTO STRICT intent FROM public.focus_group_payment_intents WHERE id=intent_id FOR UPDATE;
  IF intent.attempt<>expected_attempt OR intent.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'fg_payment_window_closed'; END IF;
  SELECT * INTO STRICT assignment FROM public.focus_group_quota_assignments WHERE member_id=intent.member_id;
  PERFORM 1 FROM public.focus_group_quota_categories WHERE bot_key=assignment.bot_key AND category=assignment.category FOR UPDATE;
  SELECT * INTO STRICT assignment FROM public.focus_group_quota_assignments WHERE member_id=intent.member_id FOR UPDATE;
  IF assignment.annulled_at IS NOT NULL OR assignment.refunded_at IS NOT NULL THEN RAISE EXCEPTION 'fg_payment_window_closed'; END IF;
  IF intent.installment=1 AND assignment.dispatched_at IS NULL THEN
    IF assignment.held_until IS NULL OR assignment.held_until<=clock_timestamp() THEN RAISE EXCEPTION 'fg_hold_expired'; END IF;
    UPDATE public.focus_group_quota_assignments SET dispatched_at=clock_timestamp() WHERE member_id=intent.member_id;
  END IF;
  -- YooKassa retains idempotency keys for 24 hours. An indeterminate request older than
  -- that window must be reconciled before another create request can be sent.
  IF intent.provider_payment_id IS NULL THEN
    UPDATE public.focus_group_payment_intents SET dispatch_started_at=coalesce(dispatch_started_at,clock_timestamp())
      WHERE id=intent.id AND (dispatch_started_at IS NULL OR dispatch_started_at>clock_timestamp()-interval '23 hours');
    IF NOT FOUND THEN RAISE EXCEPTION 'fg_quota_reconciliation'; END IF;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE focus_group_payment_intents ADD COLUMN dispatch_started_at timestamptz;
--> statement-breakpoint
UPDATE focus_group_payment_intents SET dispatch_started_at='-infinity';
--> statement-breakpoint
UPDATE focus_group_payment_intents second_part SET expires_at=fg_second_deadline(first_part.captured_at)+interval '72 hours'
  FROM focus_group_payment_intents first_part WHERE second_part.member_id=first_part.member_id AND second_part.installment=2
    AND first_part.installment=1 AND first_part.captured_at IS NOT NULL AND second_part.captured_at IS NULL;
--> statement-breakpoint
-- Only the authenticated provider cancellation path rotates an attempt. Never release
-- a dispatched place on local timeout, while a capture notification may still arrive.
CREATE FUNCTION fg_reset_quota_on_cancel() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NEW.attempt<>OLD.attempt THEN
    IF OLD.captured_at IS NOT NULL OR OLD.provider_payment_id IS NULL OR NEW.provider_payment_id IS NOT NULL OR NEW.attempt<>OLD.attempt+1
      THEN RAISE EXCEPTION 'fg_attempt_transition_invalid'; END IF;
    NEW.dispatch_started_at:=NULL;
    IF OLD.installment=1 THEN
      UPDATE public.focus_group_quota_assignments SET dispatched_at=NULL,held_until=NULL WHERE member_id=OLD.member_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER fg_reset_quota_on_cancel BEFORE UPDATE OF attempt ON focus_group_payment_intents FOR EACH ROW EXECUTE FUNCTION fg_reset_quota_on_cancel();

--> statement-breakpoint
-- Preserve the first payment for staff's refund/transfer decision. If the second
-- charge could still have succeeded, wait for a verified provider observation.
CREATE FUNCTION fg_annul_overdue(scope text) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE candidate uuid; affected integer:=0;
BEGIN
  FOR candidate IN SELECT m.id FROM public.focus_group_members m
    JOIN public.focus_group_quota_assignments a ON a.member_id=m.id
    JOIN public.focus_group_payment_intents p ON p.member_id=m.id AND p.installment=1
    WHERE m.bot_key=scope AND a.annulled_at IS NULL AND a.refunded_at IS NULL AND p.plan='split'
      AND p.captured_at<=p.expires_at AND clock_timestamp()>public.fg_second_deadline(p.captured_at)+interval '72 hours'
    ORDER BY m.id FOR UPDATE OF m SKIP LOCKED
  LOOP
    UPDATE public.focus_group_quota_assignments SET annulled_at=clock_timestamp(), held_until=NULL, dispatched_at=NULL
      WHERE member_id=candidate AND annulled_at IS NULL AND refunded_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM public.focus_group_payment_intents p WHERE p.member_id=candidate AND p.installment=2
          AND ((p.captured_at IS NULL AND (p.dispatch_started_at IS NOT NULL OR p.provider_payment_id IS NOT NULL))
            OR p.captured_at<=p.expires_at));
    IF FOUND THEN affected:=affected+1; END IF;
  END LOOP;
  PERFORM public.fg_release_refunded_quota(a.member_id) FROM public.focus_group_quota_assignments a
    JOIN public.focus_group_payment_intents p ON p.member_id=a.member_id AND p.installment=1
    WHERE a.bot_key=scope AND a.refunded_at IS NULL AND p.captured_at IS NOT NULL AND NOT public.fg_payment_retains_value(p.id,p.amount_minor);
  RETURN affected;
END $$;

--> statement-breakpoint
-- Previous binaries may still be draining during cutover. They have no explicit
-- before-dispatch call, so conservatively pin their place inside the old entry point.
CREATE OR REPLACE FUNCTION fg_reserve_payment(scope_key text,tg bigint,selected_plan text,part smallint)
RETURNS public.focus_group_payment_intents LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE intent public.focus_group_payment_intents;
BEGIN
  intent:=public.fg_reserve_quota_payment(scope_key,tg,selected_plan,part);
  PERFORM public.fg_begin_dispatch(intent.id,intent.attempt);
  RETURN intent;
END $$;

--> statement-breakpoint
-- Called while the verified refund path owns the member lock, or by the worker
-- after a previously indeterminate second attempt becomes terminal.
CREATE FUNCTION fg_release_refunded_quota(participant uuid) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,public,pg_temp AS $$
  UPDATE public.focus_group_quota_assignments a SET refunded_at=clock_timestamp(), held_until=NULL, dispatched_at=NULL
  WHERE a.member_id=participant AND a.refunded_at IS NULL
    AND EXISTS (SELECT 1 FROM public.focus_group_payment_intents first_part WHERE first_part.member_id=a.member_id
      AND first_part.installment=1 AND first_part.captured_at IS NOT NULL
      AND NOT public.fg_payment_retains_value(first_part.id,first_part.amount_minor))
    AND NOT EXISTS (SELECT 1 FROM public.focus_group_payment_intents p WHERE p.member_id=a.member_id AND
      ((p.captured_at IS NULL AND (p.provider_payment_id IS NOT NULL OR p.dispatch_started_at IS NOT NULL))
        OR (p.captured_at IS NOT NULL AND public.fg_payment_retains_value(p.id,p.amount_minor))))
$$;
--> statement-breakpoint
CREATE FUNCTION fg_quota_refund_observed() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM public.fg_release_refunded_quota((SELECT member_id FROM public.focus_group_payment_intents WHERE id=NEW.intent_id));
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER fg_quota_refund_observed AFTER INSERT ON focus_group_refunds FOR EACH ROW EXECUTE FUNCTION fg_quota_refund_observed();
--> statement-breakpoint
CREATE FUNCTION fg_quota_cancel_observed() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM public.fg_release_refunded_quota(NEW.member_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER fg_quota_cancel_observed AFTER UPDATE OF attempt ON focus_group_payment_intents FOR EACH ROW
  WHEN (NEW.attempt<>OLD.attempt) EXECUTE FUNCTION fg_quota_cancel_observed();
