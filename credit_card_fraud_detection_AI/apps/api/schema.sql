CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) NOT NULL PRIMARY KEY,
  email VARCHAR(254) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  role ENUM('admin', 'analyst') NOT NULL DEFAULT 'analyst',
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS transactions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  created_by CHAR(36) NOT NULL,
  merchant VARCHAR(120) NOT NULL,
  category VARCHAR(32) NOT NULL,
  amount DECIMAL(14,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  country CHAR(2) NOT NULL,
  card_last4 CHAR(4) NULL,
  channel ENUM('in_person', 'ecommerce', 'keyed') NOT NULL,
  device_known BOOLEAN NOT NULL DEFAULT TRUE,
  prior_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  transaction_time DATETIME(3) NOT NULL,
  feature_json JSON NOT NULL,
  probability DECIMAL(7,6) NOT NULL,
  risk_score TINYINT UNSIGNED NOT NULL,
  decision ENUM('approve', 'review', 'decline') NOT NULL,
  review_label TINYINT NULL,
  review_note VARCHAR(500) NULL,
  reviewed_by CHAR(36) NULL,
  reviewed_at DATETIME(3) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_transactions_user FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT fk_transactions_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id),
  INDEX idx_transactions_created (created_at),
  INDEX idx_transactions_decision_created (decision, created_at),
  INDEX idx_transactions_review (review_label, reviewed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS model_state (
  id TINYINT NOT NULL PRIMARY KEY,
  weights_json JSON NOT NULL,
  sample_count INT UNSIGNED NOT NULL DEFAULT 0,
  trained_at DATETIME(3) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS audit_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  actor_id CHAR(36) NOT NULL,
  action VARCHAR(64) NOT NULL,
  transaction_id CHAR(36) NULL,
  details JSON NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_audit_actor FOREIGN KEY (actor_id) REFERENCES users(id),
  CONSTRAINT fk_audit_transaction FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  INDEX idx_audit_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

