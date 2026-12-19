-- Keep only an unfinished command's body for an exact retry after a lost
-- response. Completed or superseded operations retain no source text.
CREATE TABLE IF NOT EXISTS weforge_collab.runtime_operations (
    workspace_id uuid NOT NULL REFERENCES weforge_collab.workspaces ON DELETE CASCADE,
    request_id uuid NOT NULL,
    operation_sequence bigint GENERATED ALWAYS AS IDENTITY,
    action text NOT NULL CHECK (action IN ('start','stop')),
    confirmation text,
    pending bytea,
    result jsonb,
    PRIMARY KEY (workspace_id,request_id)
);

-- As in schema.sql, avoid taking a SHARE lock during normal restarts.
DO $$
BEGIN
    IF to_regclass('weforge_collab.runtime_by_workspace_sequence') IS NULL THEN
        CREATE UNIQUE INDEX runtime_by_workspace_sequence ON weforge_collab.runtime_operations
            (workspace_id,operation_sequence DESC);
    END IF;
END;
$$;
