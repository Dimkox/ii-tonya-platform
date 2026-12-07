ALTER TABLE public.focus_group_quota_categories
  DROP CONSTRAINT focus_group_quota_categories_capacity_check,
  ADD CONSTRAINT focus_group_quota_categories_capacity_check CHECK (capacity BETWEEN 10 AND 20),
  ALTER COLUMN configured_by DROP NOT NULL,
  ADD COLUMN configured_by_db_role text,
  ADD CONSTRAINT fg_quota_configuration_source CHECK (
    (configured_by IS NOT NULL AND configured_by_db_role IS NULL) OR
    (configured_by IS NULL AND configured_by_db_role IS NOT NULL AND configured_by_db_role <> '')
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.fg_set_quota(scope text, label text, seats integer, actor bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF actor IS NULL OR actor <= 0 OR seats IS NULL OR seats NOT BETWEEN 10 AND 20
    OR label IS NULL OR length(label) NOT BETWEEN 1 AND 64 OR label <> btrim(label)
  THEN RETURN false; END IF;

  INSERT INTO public.focus_group_quota_categories (bot_key, category, capacity, configured_by)
    VALUES (scope, label, seats, actor) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM public.focus_group_quota_categories
    WHERE bot_key = scope AND category = label FOR UPDATE;
  IF (SELECT count(*) FROM public.focus_group_quota_assignments
      WHERE bot_key = scope AND category = label
        AND (dispatched_at IS NOT NULL OR held_until > clock_timestamp())) > seats
  THEN RETURN false; END IF;

  UPDATE public.focus_group_quota_categories
    SET capacity = seats, configured_by = actor, configured_by_db_role = NULL
    WHERE bot_key = scope AND category = label;
  RETURN true;
END $$;
--> statement-breakpoint
-- Explicit operator action. Installing this migration never changes campaign data.
CREATE FUNCTION public.fg_set_campaign_quotas(scope text) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF scope IS NULL OR btrim(scope) = '' OR scope <> btrim(scope) THEN
    RAISE EXCEPTION 'fg_bot_scope_required';
  END IF;
  INSERT INTO public.focus_group_quota_categories AS existing
      (bot_key, category, capacity, configured_by_db_role)
    SELECT scope, category, 20, session_user
    FROM (VALUES ('Голова и душа'), ('Тело'), ('Движение'), ('Организаторы'),
                 ('Владельцы пространств')) AS campaign(category)
    ORDER BY category
    ON CONFLICT (bot_key, category) DO UPDATE
      SET capacity = EXCLUDED.capacity, configured_by = NULL,
          configured_by_db_role = EXCLUDED.configured_by_db_role
      WHERE existing.capacity < EXCLUDED.capacity;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fg_set_campaign_quotas(text) FROM PUBLIC;
