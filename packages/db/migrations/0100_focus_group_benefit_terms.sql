CREATE INDEX fg_bonus_paid_payer_idx ON focus_group_payment_intents (payer_user_id, captured_at)
  WHERE payer_user_id IS NOT NULL AND captured_at IS NOT NULL AND captured_at <= expires_at;
--> statement-breakpoint
-- Resolve the benefit against the authenticated payer at the grant date.
CREATE FUNCTION fg_has_bonus_term(subject uuid, granted timestamptz)
RETURNS boolean LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  WITH paid AS (
    SELECT p.member_id, p.installment, p.plan, p.captured_at
    FROM public.focus_group_payment_intents p
    WHERE p.payer_user_id = subject AND p.captured_at <= granted
      AND p.captured_at <= p.expires_at
      AND p.amount_minor > (
        SELECT coalesce(sum(r.amount_minor), 0) FROM public.focus_group_refunds r
        WHERE r.intent_id = p.id AND r.provider_created_at <= granted
      )
  )
  SELECT EXISTS (
    SELECT 1 FROM paid first_payment
    JOIN public.focus_group_members member ON member.id = first_payment.member_id
    WHERE first_payment.installment = 1
      AND (member.declined_at IS NULL OR member.declined_at > granted)
      AND (first_payment.plan = 'full'
        OR granted <= public.fg_second_deadline(first_payment.captured_at)
        OR EXISTS (
          SELECT 1 FROM paid second_payment
          WHERE second_payment.member_id = first_payment.member_id
            AND second_payment.installment = 2
        ))
  )
$$;
--> statement-breakpoint
CREATE FUNCTION fg_bonus_expiry(granted timestamptz)
RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT ((granted AT TIME ZONE 'Europe/Moscow') + interval '18 months') AT TIME ZONE 'Europe/Moscow'
$$;
--> statement-breakpoint
ALTER TABLE client_coupon_grants DROP CONSTRAINT client_coupon_grants_expiry,
  ADD CONSTRAINT client_coupon_grants_expiry CHECK (
    isfinite(captured_at) AND isfinite(expires_at)
    AND expires_at IN (captured_at + interval '1080 hours', public.fg_bonus_expiry(captured_at))
  );
--> statement-breakpoint
CREATE FUNCTION fg_set_coupon_expiry() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.fg_has_bonus_term(NEW.user_id, NEW.captured_at) THEN
    NEW.expires_at := public.fg_bonus_expiry(NEW.captured_at);
  ELSIF NEW.expires_at IS DISTINCT FROM NEW.captured_at + interval '1080 hours' THEN
    RAISE EXCEPTION 'client coupon expiry mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER fg_coupon_term BEFORE INSERT ON client_coupon_grants
FOR EACH ROW EXECUTE FUNCTION fg_set_coupon_expiry();
--> statement-breakpoint
ALTER TABLE expert_referral_reward_grants DROP CONSTRAINT expert_reward_grant_expiry_exact,
  ADD CONSTRAINT expert_reward_grant_expiry_exact CHECK (
    expires_at IN (granted_at + interval '365 days', public.fg_bonus_expiry(granted_at))
  );
--> statement-breakpoint
CREATE FUNCTION fg_set_expert_reward_expiry() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.experts e
    WHERE e.id = NEW.expert_id AND public.fg_has_bonus_term(e.user_id, NEW.granted_at)
  ) THEN
    NEW.expires_at := public.fg_bonus_expiry(NEW.granted_at);
  ELSIF NEW.expires_at IS DISTINCT FROM NEW.granted_at + interval '365 days' THEN
    RAISE EXCEPTION 'expert reward grant expiry mismatch'
      USING ERRCODE = '23514', CONSTRAINT = 'expert_reward_grant_expiry_exact';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER fg_expert_reward_term BEFORE INSERT ON expert_referral_reward_grants
FOR EACH ROW EXECUTE FUNCTION fg_set_expert_reward_expiry();
