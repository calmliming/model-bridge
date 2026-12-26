ALTER TABLE "account_groups" ADD COLUMN IF NOT EXISTS "gemini_search_price_per_1k" double precision NOT NULL DEFAULT 0;
