CREATE TABLE IF NOT EXISTS weforge_collab.file_versions (
    workspace_id uuid NOT NULL,
    file_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 0),
    label text NOT NULL,
    creator text,
    kind text NOT NULL CHECK (kind IN ('manual','auto','backup','restore')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    content bytea NOT NULL CHECK (octet_length(content) <= 1048576),
    PRIMARY KEY (workspace_id, file_id, revision),
    FOREIGN KEY (workspace_id, file_id)
        REFERENCES weforge_collab.documents (workspace_id, file_id) ON DELETE CASCADE
);
