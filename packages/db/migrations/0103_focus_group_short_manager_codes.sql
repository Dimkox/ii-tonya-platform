ALTER TABLE focus_group_sales_managers
  ADD COLUMN short_number integer GENERATED ALWAYS AS IDENTITY
    (MINVALUE 0 MAXVALUE 9999 START WITH 0 NO CYCLE),
  ADD CONSTRAINT focus_group_sales_managers_short_number_key UNIQUE (short_number);
--> statement-breakpoint
CREATE FUNCTION fg_register_sales_manager_short(scope_key text, tg bigint)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE canonical text;
BEGIN
  canonical := public.fg_register_sales_manager(scope_key, tg);
  IF canonical IS NULL THEN RETURN NULL; END IF;
  RETURN (SELECT 'MG_FG_' || lpad(short_number::text, 4, '0')
    FROM public.focus_group_sales_managers WHERE promo_code = canonical AND bot_key = scope_key);
END $$;
--> statement-breakpoint
CREATE FUNCTION fg_enter_offer_by_code(scope_key text, tg bigint, supplied_code text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE canonical text := supplied_code;
BEGIN
  IF supplied_code ~ '^MG_FG_[0-9]{4}$' THEN
    SELECT promo_code INTO canonical FROM public.focus_group_sales_managers
      WHERE bot_key = scope_key AND short_number = substring(supplied_code FROM 7)::integer;
    IF canonical IS NULL THEN RETURN NULL; END IF;
  END IF;
  RETURN public.fg_enter_offer(scope_key, tg, canonical);
END $$;
