-- Contract details are supplied privately by the project operator after signature.
-- Only the separately authorized public name may appear in the participant offer.
CREATE TABLE focus_group_manager_contracts (
  manager_id uuid PRIMARY KEY REFERENCES focus_group_sales_managers(id),
  full_name text NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 200 AND full_name !~ '[[:cntrl:]]'),
  inn text NOT NULL CHECK (inn ~ '^([0-9]{10}|[0-9]{12})$'),
  signed_on date NOT NULL CHECK (isfinite(signed_on)),
  contract_ref text NOT NULL CHECK (contract_ref ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'),
  public_name text,
  public_name_approved boolean NOT NULL DEFAULT false,
  CONSTRAINT fg_contract_public_name CHECK (
    (public_name IS NULL AND NOT public_name_approved) OR
    (public_name IS NOT NULL AND public_name_approved AND length(trim(public_name)) BETWEEN 1 AND 64
     AND public_name !~ '[[:cntrl:][:digit:]]')
  )
);
REVOKE ALL ON TABLE focus_group_manager_contracts FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE focus_group_payment_intents
  ADD COLUMN second_receipt_status text,
  ADD COLUMN second_receipt_due_at timestamptz,
  ADD CONSTRAINT fg_second_receipt_status CHECK (
    (second_receipt_status IS NULL AND second_receipt_due_at IS NULL) OR
    (second_receipt_status IS NOT NULL AND installment=2 AND captured_at IS NOT NULL AND
      ((second_receipt_status='pending' AND second_receipt_due_at IS NOT NULL AND isfinite(second_receipt_due_at)) OR
       (second_receipt_status IN ('sending','sent','unavailable','unknown') AND second_receipt_due_at IS NULL)))
  );
CREATE INDEX fg_second_receipt_due ON focus_group_payment_intents(second_receipt_due_at,id)
  WHERE second_receipt_status='pending';
--> statement-breakpoint
-- Observe the first authoritative capture transition only. Replayed provider events
-- for already-settled installments must never enqueue historical messages.
CREATE FUNCTION fg_queue_second_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  NEW.second_receipt_status:='pending';
  NEW.second_receipt_due_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER fg_second_receipt_on_capture BEFORE UPDATE OF captured_at ON focus_group_payment_intents
  FOR EACH ROW WHEN (OLD.captured_at IS NULL AND NEW.captured_at IS NOT NULL
    AND NEW.installment=2 AND NEW.plan='split' AND NEW.captured_at<=NEW.expires_at)
  EXECUTE FUNCTION fg_queue_second_receipt();
