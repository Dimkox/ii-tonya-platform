ALTER TABLE lm_events DROP CONSTRAINT lm_events_kind_check;
ALTER TABLE lm_events ADD CONSTRAINT lm_events_kind_check CHECK (kind IN
  ('staff_contract','staff_scan','staff_help','staff_payout','promo_approved',
   'promo_rejected','promo_docs','promo_paid','promo_threshold','promo_accrued'));
--> statement-breakpoint
-- request_id identifies the immutable commission row for this kind of notice.
CREATE UNIQUE INDEX lm_event_one_accrual_notice ON lm_events(request_id) WHERE kind='promo_accrued';
--> statement-breakpoint
CREATE FUNCTION lm_notify_commission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO lm_events(kind,tg_user_id,request_id,payload)
    SELECT 'promo_accrued',p.tg_user_id,NEW.transaction_id,jsonb_build_object('amount',NEW.amount)
    FROM partners_lm_temp p WHERE p.id=NEW.partner_id AND p.is_current AND p.tg_user_id IS NOT NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER lm_notify_commission AFTER INSERT ON lm_commissions_log
  FOR EACH ROW EXECUTE FUNCTION lm_notify_commission();
