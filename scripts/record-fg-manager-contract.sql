-- Input is a single private CSV row on stdin. Never put contract data in arguments.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set QUIET on
BEGIN;
CREATE TEMP TABLE fg_contract_input (
  bot_key text NOT NULL, promo_code text NOT NULL, full_name text NOT NULL,
  inn text NOT NULL, signed_on date NOT NULL, contract_ref text NOT NULL,
  public_name text, public_name_approved boolean NOT NULL
) ON COMMIT DROP;
\copy fg_contract_input FROM pstdin WITH (FORMAT csv)
DO $$
DECLARE submitted fg_contract_input%ROWTYPE; manager uuid;
BEGIN
  SELECT * INTO STRICT submitted FROM fg_contract_input;
  IF submitted.signed_on > (clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date THEN
    RAISE EXCEPTION 'fg_contract_future_signature';
  END IF;
  SELECT id INTO STRICT manager FROM public.focus_group_sales_managers
    WHERE bot_key=submitted.bot_key AND promo_code=submitted.promo_code AND
      (archived_at IS NULL OR (submitted.public_name IS NULL AND NOT submitted.public_name_approved
        AND EXISTS (SELECT 1 FROM public.focus_group_manager_contracts c WHERE c.manager_id=focus_group_sales_managers.id)))
    FOR NO KEY UPDATE;
  INSERT INTO public.focus_group_manager_contracts AS contract
    (manager_id, full_name, inn, signed_on, contract_ref, public_name, public_name_approved)
    VALUES (manager,submitted.full_name,submitted.inn,submitted.signed_on,submitted.contract_ref,
      submitted.public_name,submitted.public_name_approved)
  ON CONFLICT (manager_id) DO UPDATE SET public_name=excluded.public_name,
    public_name_approved=excluded.public_name_approved
    WHERE (contract.full_name,contract.inn,contract.signed_on,contract.contract_ref)=
      (excluded.full_name,excluded.inn,excluded.signed_on,excluded.contract_ref);
  IF NOT FOUND THEN RAISE EXCEPTION 'fg_contract_identity_conflict'; END IF;
END $$;
COMMIT;
\echo Contract recorded.
