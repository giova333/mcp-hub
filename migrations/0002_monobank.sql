-- Local copy of monobank statements. Amounts are in minor units (kopiyky, cents).
CREATE TABLE IF NOT EXISTS monobank_transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  time INTEGER NOT NULL,
  description TEXT,
  mcc INTEGER,
  original_mcc INTEGER,
  hold INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL,
  operation_amount INTEGER,
  currency_code INTEGER,
  commission_rate INTEGER,
  cashback_amount INTEGER,
  balance INTEGER,
  comment TEXT,
  receipt_id TEXT,
  counter_edrpou TEXT,
  counter_iban TEXT,
  counter_name TEXT,
  -- Lower-cased description, comment and counterparty, for case-insensitive search in any alphabet.
  search_text TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monobank_tx_time ON monobank_transactions (time);
CREATE INDEX IF NOT EXISTS idx_monobank_tx_account_time ON monobank_transactions (account_id, time);

-- Which period of each account's history is already saved.
CREATE TABLE IF NOT EXISTS monobank_sync (
  account_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  currency_code INTEGER,
  covered_from INTEGER,
  covered_to INTEGER,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  forward_window INTEGER,
  last_error TEXT,
  updated_at INTEGER
);
