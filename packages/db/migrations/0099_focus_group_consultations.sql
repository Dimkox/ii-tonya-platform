-- A timer claim belongs to one consented private promo identity. A staff lead
-- belongs to the immutable FG member, preserving manager / organic attribution.
CREATE TABLE focus_group_organic_offers (
  bot_key text NOT NULL CHECK (length(bot_key) BETWEEN 1 AND 128),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempted_at timestamptz NOT NULL,
  retry_at timestamptz,
  delivered_at timestamptz,
  PRIMARY KEY (bot_key, user_id),
  CHECK (isfinite(attempted_at) AND (retry_at IS NULL OR (isfinite(retry_at) AND retry_at > attempted_at))),
  CHECK (delivered_at IS NULL OR (isfinite(delivered_at) AND delivered_at >= attempted_at AND retry_at IS NULL))
);
--> statement-breakpoint
CREATE TABLE focus_group_consultations (
  member_id uuid PRIMARY KEY REFERENCES focus_group_members(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('fg_interest_self_service', 'fg_question_manager')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempted_at timestamptz,
  retry_at timestamptz,
  delivered_at timestamptz,
  CHECK (isfinite(requested_at) AND (attempted_at IS NULL OR (isfinite(attempted_at) AND attempted_at >= requested_at))),
  CHECK (retry_at IS NULL OR (attempted_at IS NOT NULL AND isfinite(retry_at) AND retry_at > attempted_at)),
  CHECK (delivered_at IS NULL OR (attempted_at IS NOT NULL AND isfinite(delivered_at) AND delivered_at >= attempted_at AND retry_at IS NULL))
);
--> statement-breakpoint
CREATE INDEX focus_group_consultations_pending_idx ON focus_group_consultations (requested_at, member_id)
  WHERE delivered_at IS NULL AND (attempted_at IS NULL OR retry_at IS NOT NULL);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fg_offer_source(
  observed_at timestamptz, sales_manager_id uuid, lead_manager_id uuid, guide_delivered_at timestamptz
) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN NOT public.fg_offer_open(observed_at) THEN NULL
    WHEN sales_manager_id IS NOT NULL THEN 'MANAGER'
    WHEN lead_manager_id IS NOT NULL THEN 'LEAD_MANAGER'
    WHEN isfinite(guide_delivered_at) AND observed_at - guide_delivered_at >= interval '24 hours' THEN 'SELF_SERVICE'
    ELSE NULL
  END
$$;
--> statement-breakpoint
CREATE FUNCTION fg_organic_offer_recipients(scope_key text, observed_at timestamptz)
RETURNS TABLE(user_id uuid, telegram_id text) LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT c.user_id, c.external_chat_id
  FROM public.channel_identities c
  JOIN public.users u ON u.id=c.user_id AND u.active
  JOIN public.expert_promo_funnel_state f ON f.user_id=c.user_id
  JOIN public.expert_promo_guide_work g ON g.user_id=c.user_id AND g.status='delivered'
  LEFT JOIN public.focus_group_members m ON m.bot_key=c.bot_key AND m.telegram_user_id::text=c.external_id
  WHERE c.bot_key=scope_key AND c.provider='telegram' AND c.status='active'
    AND c.external_id=c.external_chat_id AND c.external_id ~ '^[1-9][0-9]{0,15}$'
    AND f.status='WAITING_FOR_LAUNCH' AND NOT f.opt_out_ref
    AND public.fg_offer_source(observed_at,NULL,NULL,g.delivered_at)='SELF_SERVICE'
    AND (m.id IS NULL OR (m.source_type='SELF_SERVICE' AND m.declined_at IS NULL AND m.enrollment_closed_at IS NULL))
    AND NOT EXISTS (SELECT 1 FROM public.focus_group_payment_intents p WHERE p.member_id=m.id AND p.captured_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM public.lm_attributions a WHERE a.bot_key=c.bot_key AND a.tg_user_id::text=c.external_id)
$$;
