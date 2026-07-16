PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS family_plan_requests (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  requested_person_limit INTEGER NOT NULL CHECK (requested_person_limit >= 11),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  review_note TEXT,
  FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS plan_requests_family_idx ON family_plan_requests(family_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS plan_requests_one_pending_idx ON family_plan_requests(family_id) WHERE status = 'pending';
