-- Executed after schema.sql in the same bootstrap transaction. Avoid taking
-- an exclusive table lock on every startup when the column already exists.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = 'weforge_collab.documents'::regclass
          AND attname = 'path_version' AND NOT attisdropped
    ) THEN
        ALTER TABLE weforge_collab.documents
            ADD COLUMN path_version bigint NOT NULL DEFAULT 0 CHECK (path_version >= 0);
    END IF;
END;
$$;
