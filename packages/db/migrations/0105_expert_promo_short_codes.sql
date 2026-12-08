-- Existing owners keep their canonical codes. The identity assigns a stable
-- number to their rows and never recycles an erased owner's public code.
ALTER TABLE public.expert_promo_codes
  ADD COLUMN short_number integer GENERATED ALWAYS AS IDENTITY
    (MINVALUE 0 MAXVALUE 5899999 START WITH 0 NO CYCLE),
  ADD CONSTRAINT expert_promo_codes_short_number_key UNIQUE (short_number),
  ADD CONSTRAINT expert_promo_codes_short_number_range CHECK (short_number BETWEEN 0 AND 5899999);
