-- Serialize first-time setup when several API processes start together.
SELECT pg_advisory_xact_lock(hashtextextended('weforge_collab.bootstrap', 0));

CREATE SCHEMA IF NOT EXISTS weforge_collab;

CREATE TABLE IF NOT EXISTS weforge_collab.oauth_attempts (
    state_hash bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
    browser_hash bytea NOT NULL CHECK (octet_length(browser_hash) = 32),
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS weforge_collab.github_users (
    user_id uuid PRIMARY KEY,
    github_id bigint NOT NULL UNIQUE CHECK (github_id > 0),
    login text NOT NULL
);

CREATE TABLE IF NOT EXISTS weforge_collab.sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id uuid NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS weforge_collab.memberships (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS weforge_collab.workspaces (
    workspace_id uuid PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE IF NOT EXISTS weforge_collab.documents (
    workspace_id uuid NOT NULL,
    file_id uuid NOT NULL,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    checkpoint_revision bigint NOT NULL DEFAULT 0 CHECK (checkpoint_revision >= 0),
    checkpoint bytea,
    deleted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (workspace_id, file_id),
    CHECK (checkpoint_revision <= revision),
    CHECK ((checkpoint_revision = 0) = (checkpoint IS NULL))
);

-- Older journals only knew file IDs. Expose those IDs as fallback names
-- without changing the keys referenced by updates, checkpoints or receipts.
-- Even ADD COLUMN IF NOT EXISTS queues an exclusive lock behind readers.
-- The bootstrap advisory lock above serializes this check with other starts.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = 'weforge_collab.documents'::regclass
          AND attname = 'name' AND NOT attisdropped
    ) THEN
        ALTER TABLE weforge_collab.documents ADD COLUMN name text;
    END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS weforge_collab.updates (
    workspace_id uuid NOT NULL,
    file_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    update_bytes bytea NOT NULL,
    PRIMARY KEY (workspace_id, file_id, revision),
    FOREIGN KEY (workspace_id, file_id)
        REFERENCES weforge_collab.documents (workspace_id, file_id)
);

CREATE TABLE IF NOT EXISTS weforge_collab.receipts (
    workspace_id uuid NOT NULL,
    file_id uuid NOT NULL,
    update_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    payload_sha256 bytea NOT NULL CHECK (octet_length(payload_sha256) = 32),
    PRIMARY KEY (workspace_id, file_id, update_id),
    FOREIGN KEY (workspace_id, file_id)
        REFERENCES weforge_collab.documents (workspace_id, file_id)
);

-- Even CREATE INDEX IF NOT EXISTS takes SHARE on the table before it
-- checks whether the index exists. Under the bootstrap advisory lock we
-- can skip the DDL entirely when writers are already using the schema.
DO $$
BEGIN
    IF to_regclass('weforge_collab.oauth_attempts_expiry') IS NULL THEN
        CREATE INDEX oauth_attempts_expiry ON weforge_collab.oauth_attempts (expires_at);
    END IF;
    IF to_regclass('weforge_collab.sessions_expiry') IS NULL THEN
        CREATE INDEX sessions_expiry ON weforge_collab.sessions (expires_at);
    END IF;
    IF to_regclass('weforge_collab.memberships_user') IS NULL THEN
        CREATE INDEX memberships_user ON weforge_collab.memberships (user_id);
    END IF;
    IF to_regclass('weforge_collab.documents_active_name') IS NULL THEN
        CREATE UNIQUE INDEX documents_active_name ON weforge_collab.documents
            (workspace_id, COALESCE(name, file_id::text)) WHERE NOT deleted;
    END IF;
END;
$$;
