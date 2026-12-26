import { initManagementDb } from '../management/schema'
import { pool } from './index'

/**
 * Creates every table if it does not already exist, then applies any
 * forward-compatible column additions. Runs on each boot so the app
 * starts with no separate migration step.
 */
export async function initDb(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      oauth_access_token TEXT,
      oauth_refresh_token TEXT,
      token_expires_at BIGINT,
      status TEXT NOT NULL DEFAULT 'active',
      cooldown_until BIGINT,
      proxy_url TEXT,
      weight BIGINT NOT NULL DEFAULT 1,
      concurrency_limit BIGINT,
      last_used_at BIGINT,
      group_id TEXT,
      notes TEXT,
      metadata JSONB,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE TABLE IF NOT EXISTS account_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      rate_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    ALTER TABLE account_groups ADD COLUMN IF NOT EXISTS allowed_models JSONB;
    ALTER TABLE account_groups ADD COLUMN IF NOT EXISTS gemini_search_price_per_1k DOUBLE PRECISION NOT NULL DEFAULT 0;
    ALTER TABLE account_groups ADD COLUMN IF NOT EXISTS image_billing_mode TEXT NOT NULL DEFAULT 'both';

    CREATE TABLE IF NOT EXISTS account_group_members (
      account_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      weight BIGINT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
      PRIMARY KEY (account_id, group_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agm_group_id ON account_group_members (group_id);

    CREATE TABLE IF NOT EXISTS subscription_plans (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      group_id TEXT NOT NULL,
      price DOUBLE PRECISION NOT NULL DEFAULT 0,
      daily_limit_usd DOUBLE PRECISION,
      weekly_limit_usd DOUBLE PRECISION,
      monthly_limit_usd DOUBLE PRECISION,
      validity_days BIGINT NOT NULL DEFAULT 30,
      for_sale BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE TABLE IF NOT EXISTS user_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      starts_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      daily_window_start BIGINT NOT NULL,
      weekly_window_start BIGINT NOT NULL,
      monthly_window_start BIGINT NOT NULL,
      daily_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
      weekly_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
      monthly_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
      assigned_by TEXT,
      note TEXT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user ON user_subscriptions (user_id);
    CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user_group ON user_subscriptions (user_id, group_id, status);

    CREATE TABLE IF NOT EXISTS redeem_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      code_hash TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 'balance',
      value_micros BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unused',
      batch_id TEXT,
      note TEXT,
      redeemed_by TEXT,
      redeemed_at BIGINT,
      wallet_txn_id TEXT,
      expires_at BIGINT,
      created_by TEXT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_batch_id ON redeem_codes (batch_id);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_status ON redeem_codes (status);

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      concurrency_limit BIGINT,
      balance_micros BIGINT NOT NULL DEFAULT 0,
      accepted_at BIGINT,
      last_login_at BIGINT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_unique ON users (google_sub);

    CREATE TABLE IF NOT EXISTS user_invites (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at BIGINT NOT NULL,
      accepted_at BIGINT,
      created_by TEXT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_user_invites_user_id ON user_invites (user_id);
    CREATE INDEX IF NOT EXISTS idx_user_invites_expires_at ON user_invites (expires_at);

    CREATE TABLE IF NOT EXISTS pending_user_registrations (
      email TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      sent_at BIGINT NOT NULL,
      attempts BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_pending_user_registrations_expires_at ON pending_user_registrations (expires_at);

    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      amount_micros BIGINT NOT NULL,
      balance_after_micros BIGINT NOT NULL,
      usage_log_id TEXT,
      note TEXT,
      created_by TEXT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_id ON wallet_transactions (user_id);
    CREATE INDEX IF NOT EXISTS idx_wallet_transactions_created_at ON wallet_transactions (created_at);

    CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'pending',
      amount_micros BIGINT NOT NULL,
      provider_order_id TEXT,
      payment_url TEXT,
      payment_html TEXT,
      provider_amount TEXT,
      provider_currency TEXT,
      trade_status TEXT,
      refunded_amount_micros BIGINT NOT NULL DEFAULT 0,
      wallet_transaction_id TEXT,
      note TEXT,
      expires_at BIGINT NOT NULL,
      paid_at BIGINT,
      canceled_at BIGINT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
      updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_payment_orders_user_id ON payment_orders (user_id);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders (status);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_created_at ON payment_orders (created_at);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_provider_order_id ON payment_orders (provider_order_id);

    CREATE TABLE IF NOT EXISTS payment_notification_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      notify_id TEXT NOT NULL UNIQUE,
      out_trade_no TEXT NOT NULL,
      provider_order_id TEXT,
      trade_status TEXT,
      raw_data JSONB NOT NULL,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_payment_notification_order ON payment_notification_events (out_trade_no);

    CREATE TABLE IF NOT EXISTS payment_refunds (
      id TEXT PRIMARY KEY,
      payment_order_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      amount_micros BIGINT NOT NULL,
      provider_amount TEXT NOT NULL,
      provider_currency TEXT NOT NULL DEFAULT 'CNY',
      reason TEXT,
      wallet_transaction_id TEXT,
      provider_response JSONB,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
      updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_payment_refunds_order ON payment_refunds (payment_order_id);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      owner_label TEXT,
      key_hash TEXT NOT NULL UNIQUE,
      key_secret_encrypted TEXT,
      key_prefix TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      allowed_providers JSONB,
      allowed_models JSONB,
      model_mappings JSONB,
      rate_limit BIGINT,
      concurrency_limit BIGINT,
      quota_limit DOUBLE PRECISION,
      quota_used DOUBLE PRECISION NOT NULL DEFAULT 0,
      expires_at BIGINT,
      last_used_at BIGINT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE TABLE IF NOT EXISTS usage_logs (
      id TEXT PRIMARY KEY,
      api_key_id TEXT,
      user_id TEXT,
      account_id TEXT,
      provider TEXT NOT NULL,
      model TEXT,
      request_input TEXT,
      session_key_hash TEXT,
      session_source TEXT,
      ts BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
      input_tokens BIGINT NOT NULL DEFAULT 0,
      output_tokens BIGINT NOT NULL DEFAULT 0,
      reasoning_tokens BIGINT NOT NULL DEFAULT 0,
      cache_create_tokens BIGINT NOT NULL DEFAULT 0,
      cache_read_tokens BIGINT NOT NULL DEFAULT 0,
      image_input_tokens BIGINT NOT NULL DEFAULT 0,
      image_output_tokens BIGINT NOT NULL DEFAULT 0,
      image_count BIGINT NOT NULL DEFAULT 0,
      image_size TEXT,
      image_model TEXT,
      cost DOUBLE PRECISION NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'success',
      error_code TEXT,
      error_message TEXT,
      upstream_status BIGINT,
      attempt_count BIGINT NOT NULL DEFAULT 1,
      upstream_model TEXT,
      model_mismatch BOOLEAN NOT NULL DEFAULT FALSE,
      latency_ms BIGINT,
      first_token_ms BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_usage_logs_ts ON usage_logs (ts);
    CREATE INDEX IF NOT EXISTS idx_usage_logs_api_key ON usage_logs (api_key_id);
    CREATE INDEX IF NOT EXISTS idx_usage_logs_status_ts ON usage_logs (status, ts DESC);

    CREATE TABLE IF NOT EXISTS model_pricing (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_price DOUBLE PRECISION NOT NULL DEFAULT 0,
      output_price DOUBLE PRECISION NOT NULL DEFAULT 0,
      cache_write_price DOUBLE PRECISION NOT NULL DEFAULT 0,
      cache_read_price DOUBLE PRECISION NOT NULL DEFAULT 0,
      image_input_price DOUBLE PRECISION NOT NULL DEFAULT 0,
      image_output_price DOUBLE PRECISION NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS oauth_sessions (
      state TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      account_name TEXT,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  // Forward-compatible column additions for existing databases.
  // PostgreSQL 9.6+ supports IF NOT EXISTS on ADD COLUMN, so this is idempotent.
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS weight BIGINT NOT NULL DEFAULT 1;`)
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS concurrency_limit BIGINT;`)
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS notes TEXT;`)
  await pool.query(`ALTER TABLE oauth_sessions ADD COLUMN IF NOT EXISTS account_name TEXT;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS key_secret_encrypted TEXT;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS allowed_models JSONB;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS model_mappings JSONB;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS request_input TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS session_key_hash TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS session_source TEXT;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS concurrency_limit BIGINT;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS user_id TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS first_token_ms BIGINT;`)
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS group_id TEXT;`)
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS account_group_id TEXT;`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_accounts_group_id ON accounts (group_id);`)
  await pool.query(`ALTER TABLE account_groups ADD COLUMN IF NOT EXISTS rate_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS base_cost DOUBLE PRECISION NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS bill_to TEXT NOT NULL DEFAULT 'balance';`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS reasoning_tokens BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_input_tokens BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_cache_read_tokens BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_output_tokens BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_count BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_size TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS image_model TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS error_code TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS error_message TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS upstream_status BIGINT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS attempt_count BIGINT NOT NULL DEFAULT 1;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS upstream_model TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS upstream_request_id TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS service_tier TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS billing_price JSONB;`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS usage_source TEXT NOT NULL DEFAULT 'unknown';`)
  await pool.query(`ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS model_mismatch BOOLEAN NOT NULL DEFAULT FALSE;`)
  await pool.query(`ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS image_input_price DOUBLE PRECISION NOT NULL DEFAULT 0;`)
  await pool.query(`ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS image_cache_read_price DOUBLE PRECISION;`)
  await pool.query(`ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS image_output_price DOUBLE PRECISION NOT NULL DEFAULT 0;`)
  await pool.query(`
    ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS image_request_price DOUBLE PRECISION;
    ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS video_second_480_price DOUBLE PRECISION;
    ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS video_second_768_price DOUBLE PRECISION;
    ALTER TABLE model_pricing ADD COLUMN IF NOT EXISTS video_second_1080_price DOUBLE PRECISION;
    ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS video_seconds DOUBLE PRECISION NOT NULL DEFAULT 0;
    ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS video_resolution TEXT;
    CREATE TABLE IF NOT EXISTS media_tasks (
      id TEXT PRIMARY KEY, upstream_id TEXT,
      api_key_id TEXT NOT NULL, user_id TEXT NOT NULL, account_id TEXT NOT NULL,
      base_url TEXT NOT NULL, model TEXT NOT NULL, requested_model TEXT NOT NULL, kind TEXT NOT NULL,
      status TEXT NOT NULL, progress DOUBLE PRECISION NOT NULL DEFAULT 0,
      results JSONB NOT NULL DEFAULT '[]', error TEXT, request_input TEXT,
      request_params JSONB NOT NULL, billing JSONB NOT NULL, estimated_micros BIGINT NOT NULL,
      settled BOOLEAN NOT NULL DEFAULT FALSE, next_poll_at BIGINT NOT NULL,
      polling_until BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_tasks_pending ON media_tasks (next_poll_at) WHERE settled = FALSE;
    CREATE INDEX IF NOT EXISTS media_tasks_owner ON media_tasks (user_id, api_key_id);
    CREATE INDEX IF NOT EXISTS media_tasks_account ON media_tasks (account_id) WHERE settled = FALSE;
    CREATE TABLE IF NOT EXISTS relay_reservations (
      id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL, user_id TEXT NOT NULL, account_id TEXT,
      estimated_micros BIGINT NOT NULL, balance_reserved_micros BIGINT NOT NULL,
      lease_expires_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_reservations_owner ON relay_reservations (user_id, api_key_id);
    CREATE INDEX IF NOT EXISTS relay_reservations_account ON relay_reservations (account_id);
    CREATE INDEX IF NOT EXISTS relay_reservations_expiry ON relay_reservations (lease_expires_at);
  `)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_logs_session_key_hash ON usage_logs (session_key_hash);`)
  await pool.query(`CREATE TABLE IF NOT EXISTS live_requests (
    id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL, user_id TEXT,
    provider TEXT NOT NULL, model TEXT NOT NULL, requested_model TEXT NOT NULL, request_input TEXT,
    status TEXT NOT NULL DEFAULT 'running', usage_log_id TEXT, error_code TEXT, error_message TEXT,
    http_status INTEGER, created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    finished_at BIGINT, lease_expires_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS live_requests_owner ON live_requests (user_id, created_at);
  CREATE INDEX IF NOT EXISTS live_requests_usage ON live_requests (usage_log_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_logs_status_ts ON usage_logs (status, ts DESC);`)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS concurrency_limit BIGINT;`)
  await pool.query(`CREATE TABLE IF NOT EXISTS subscription_plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    group_id TEXT NOT NULL,
    price DOUBLE PRECISION NOT NULL DEFAULT 0,
    daily_limit_usd DOUBLE PRECISION,
    weekly_limit_usd DOUBLE PRECISION,
    monthly_limit_usd DOUBLE PRECISION,
    validity_days BIGINT NOT NULL DEFAULT 30,
    for_sale BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`CREATE TABLE IF NOT EXISTS user_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    starts_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    daily_window_start BIGINT NOT NULL,
    weekly_window_start BIGINT NOT NULL,
    monthly_window_start BIGINT NOT NULL,
    daily_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    weekly_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    monthly_usage_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    assigned_by TEXT,
    note TEXT,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user ON user_subscriptions (user_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user_group ON user_subscriptions (user_id, group_id, status);`)
  await pool.query(`CREATE TABLE IF NOT EXISTS account_group_members (
    account_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    weight BIGINT,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    PRIMARY KEY (account_id, group_id)
  );`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_agm_group_id ON account_group_members (group_id);`)
  await pool.query(`CREATE TABLE IF NOT EXISTS account_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'pending',
    amount_micros BIGINT NOT NULL,
    provider_order_id TEXT,
    payment_url TEXT,
    wallet_transaction_id TEXT,
    note TEXT,
    expires_at BIGINT NOT NULL,
    paid_at BIGINT,
    canceled_at BIGINT,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS payment_html TEXT;`)
  await pool.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS provider_amount TEXT;`)
  await pool.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS provider_currency TEXT;`)
  await pool.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS trade_status TEXT;`)
  await pool.query(`ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS refunded_amount_micros BIGINT NOT NULL DEFAULT 0;`)
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_notification_events (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    notify_id TEXT NOT NULL UNIQUE,
    out_trade_no TEXT NOT NULL,
    provider_order_id TEXT,
    trade_status TEXT,
    raw_data JSONB NOT NULL,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_notification_order ON payment_notification_events (out_trade_no);`)
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_refunds (
    id TEXT PRIMARY KEY,
    payment_order_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    amount_micros BIGINT NOT NULL,
    provider_amount TEXT NOT NULL,
    provider_currency TEXT NOT NULL DEFAULT 'CNY',
    reason TEXT,
    wallet_transaction_id TEXT,
    provider_response JSONB,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  );`)
  await pool.query(`ALTER TABLE payment_refunds ADD COLUMN IF NOT EXISTS wallet_hold_transaction_id TEXT;`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_refunds_order ON payment_refunds (payment_order_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys (user_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_logs_user_id ON usage_logs (user_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_orders_user_id ON payment_orders (user_id);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders (status);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_orders_created_at ON payment_orders (created_at);`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_orders_provider_order_id ON payment_orders (provider_order_id);`)

  await pool.query(`
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT 'wallet';
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS waffo_product_id TEXT;
    CREATE TABLE IF NOT EXISTS subscription_checkouts (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_id TEXT NOT NULL,
      group_id TEXT NOT NULL, product_id TEXT NOT NULL, store_id TEXT NOT NULL,
      mode TEXT NOT NULL, price DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'creating', session_id TEXT, checkout_url TEXT,
      provider_order_id TEXT UNIQUE, subscription_id TEXT UNIQUE,
      expires_at BIGINT NOT NULL, event_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_subscription_checkouts_user ON subscription_checkouts (user_id);
    CREATE TABLE IF NOT EXISTS subscription_events (
      id TEXT PRIMARY KEY, checkout_id TEXT, event_type TEXT NOT NULL, payload JSONB NOT NULL,
      created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );
  `)

  await pool.query(`
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS quota_mode TEXT NOT NULL DEFAULT 'spend';
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS usage_profile TEXT NOT NULL DEFAULT 'base';
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS five_hour_limit_points DOUBLE PRECISION;
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS weekly_limit_points DOUBLE PRECISION;
    ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS monthly_limit_points DOUBLE PRECISION;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS five_hour_window_start BIGINT;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS five_hour_usage_points DOUBLE PRECISION NOT NULL DEFAULT 0;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS weekly_points_start BIGINT;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS weekly_usage_points DOUBLE PRECISION NOT NULL DEFAULT 0;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS monthly_points_start BIGINT;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS monthly_usage_points DOUBLE PRECISION NOT NULL DEFAULT 0;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS billing_period_start BIGINT;
    ALTER TABLE user_subscriptions ADD COLUMN IF NOT EXISTS billing_period_end BIGINT;
    ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS subscription_id TEXT;
    ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS subscription_points DOUBLE PRECISION;
  `)

  await initManagementDb()

  // One-time backfill: migrate the legacy single-group accounts.group_id into
  // the many-to-many membership table. Gated by a settings flag so it runs
  // exactly once — otherwise an admin removing a membership would see it
  // reappear on the next boot. The old group_id column is kept (deprecated).
  const backfilled = await pool.query<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'agm_backfilled'`,
  )
  if (backfilled.rows[0]?.value !== '1') {
    await pool.query(
      `INSERT INTO account_group_members (account_id, group_id, weight, created_at)
       SELECT id, group_id, NULL, created_at FROM accounts WHERE group_id IS NOT NULL
       ON CONFLICT (account_id, group_id) DO NOTHING`,
    )
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('agm_backfilled', '1')
       ON CONFLICT (key) DO UPDATE SET value = '1'`,
    )
  }
}
