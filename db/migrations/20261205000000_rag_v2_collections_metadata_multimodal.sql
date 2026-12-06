-- Octo Schema: Slice M1 — ParadeDB + VectorChord PG16 & RAG v2 (`halfvec(1024)`)
--
-- Upgrades the derived RAG vector store cleanly to `halfvec(1024)` (pruning
-- legacy 512d derived embeddings while keeping canonical documents, versions,
-- and chunks intact), adds app-defined collections, structured metadata
-- filtering, similarity/score thresholds, multimodal chunk provenance, dual
-- `text`/`multimodal` embedding spaces, and conditional ParadeDB BM25 +
-- VectorChord RaBitQ indexes with graceful fallback to `hnsw` + `content_tsv`.
--
-- Fully idempotent: safe to run on fresh databases or existing PG16 clusters,
-- and safe if re-executed.

-- 1. Collections, structured metadata, and app-owned external IDs on documents.
ALTER TABLE octo.documents
    ADD COLUMN IF NOT EXISTS collection TEXT NOT NULL DEFAULT 'default',
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE octo.documents
    DROP CONSTRAINT IF EXISTS documents_unique_title;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'documents_unique_collection_title'
          AND conrelid = 'octo.documents'::regclass
    ) THEN
        ALTER TABLE octo.documents
            ADD CONSTRAINT documents_unique_collection_title UNIQUE (workspace_id, collection, title);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_workspace_collection_external_id
    ON octo.documents (workspace_id, collection, external_id)
    WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_documents_workspace_collection
    ON octo.documents (workspace_id, collection);

CREATE INDEX IF NOT EXISTS idx_documents_metadata_gin
    ON octo.documents USING gin (metadata jsonb_path_ops);

-- 2. Multimodal chunk provenance (modality, media file reference, structured locator).
ALTER TABLE octo.chunks
    ADD COLUMN IF NOT EXISTS modality TEXT NOT NULL DEFAULT 'text',
    ADD COLUMN IF NOT EXISTS media_file_id UUID REFERENCES octo.files(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS locator JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chunks_modality_check'
          AND conrelid = 'octo.chunks'::regclass
    ) THEN
        ALTER TABLE octo.chunks
            ADD CONSTRAINT chunks_modality_check
            CHECK (modality IN ('text', 'image', 'pdf_page', 'audio', 'video'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_chunks_workspace_modality
    ON octo.chunks (workspace_id, modality);

-- 3. Dual embedding spaces (`text` and `multimodal`) on configs and embeddings.
ALTER TABLE octo.embedding_configs
    ADD COLUMN IF NOT EXISTS embedding_space TEXT NOT NULL DEFAULT 'text';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'embedding_configs_space_check'
          AND conrelid = 'octo.embedding_configs'::regclass
    ) THEN
        ALTER TABLE octo.embedding_configs
            ADD CONSTRAINT embedding_configs_space_check
            CHECK (embedding_space IN ('text', 'multimodal'));
    END IF;
END $$;

ALTER TABLE octo.embedding_configs
    DROP CONSTRAINT IF EXISTS embedding_configs_unique;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'embedding_configs_unique'
          AND conrelid = 'octo.embedding_configs'::regclass
    ) THEN
        ALTER TABLE octo.embedding_configs
            ADD CONSTRAINT embedding_configs_unique
            UNIQUE (workspace_id, embedding_space, model, model_version, chunker, chunk_size, chunk_overlap);
    END IF;
END $$;

ALTER TABLE octo.embeddings
    ADD COLUMN IF NOT EXISTS embedding_space TEXT NOT NULL DEFAULT 'text';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'embeddings_space_check'
          AND conrelid = 'octo.embeddings'::regclass
    ) THEN
        ALTER TABLE octo.embeddings
            ADD CONSTRAINT embeddings_space_check
            CHECK (embedding_space IN ('text', 'multimodal'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_embeddings_workspace_space
    ON octo.embeddings (workspace_id, embedding_space);

-- Allow operator+ upsert (`ON CONFLICT DO UPDATE`) on derived chunks & embeddings
-- under RLS; the restrictive `tenant_scope_fence` policy still confines every
-- session to its bound workspace.
DROP POLICY IF EXISTS chunks_update_operator ON octo.chunks;
CREATE POLICY chunks_update_operator ON octo.chunks
    FOR UPDATE
    USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'))
    WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS embeddings_update_operator ON octo.embeddings;
CREATE POLICY embeddings_update_operator ON octo.embeddings
    FOR UPDATE
    USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'))
    WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

-- 4. Prune legacy 512d derived embeddings and upgrade cleanly to `halfvec(1024)`.
--    Guarded by the current column type so re-running the migration is a no-op
--    and never truncates freshly built 1024d vectors.
DO $$
DECLARE
    col_type TEXT;
BEGIN
    SELECT format_type(a.atttypid, a.atttypmod) INTO col_type
    FROM pg_attribute a
    WHERE a.attrelid = 'octo.embeddings'::regclass
      AND a.attname = 'embedding'
      AND NOT a.attisdropped;

    IF col_type IS DISTINCT FROM 'halfvec(1024)' THEN
        EXECUTE 'TRUNCATE TABLE octo.embeddings';
        EXECUTE 'DROP INDEX IF EXISTS octo.idx_embeddings_hnsw';
        EXECUTE 'DROP INDEX IF EXISTS octo.idx_embeddings_vchordrq';
        EXECUTE 'ALTER TABLE octo.embeddings ALTER COLUMN embedding TYPE halfvec(1024)';
    END IF;
END $$;

UPDATE octo.embedding_configs SET dimensions = 1024 WHERE dimensions <> 1024;

-- Fallback vector index available on every pgvector cluster (including CI).
CREATE INDEX IF NOT EXISTS idx_embeddings_hnsw
    ON octo.embeddings USING hnsw (embedding halfvec_cosine_ops);

-- 5. Conditionally activate VectorChord (`vchordrq`) and ParadeDB (`pg_search` BM25)
--    when the Postgres cluster has those extensions installed and preloaded.
DO $$
DECLARE
    preloaded TEXT := coalesce(current_setting('shared_preload_libraries', true), '');
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vchord')
       AND position('vchord' in preloaded) > 0 THEN
        BEGIN
            EXECUTE 'CREATE EXTENSION IF NOT EXISTS vchord CASCADE';
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_embeddings_vchordrq ON octo.embeddings USING vchordrq (embedding halfvec_cosine_ops)';
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'VectorChord index skipped: %', SQLERRM;
        END;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_search')
       AND position('pg_search' in preloaded) > 0 THEN
        BEGIN
            EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_search';
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_chunks_bm25 ON octo.chunks USING bm25 (id, workspace_id, content) WITH (key_field = ''id'')';
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'ParadeDB BM25 index skipped: %', SQLERRM;
        END;
    END IF;
END $$;

-- 6. Structured metadata filter evaluator supporting exact equality plus
--    $in, $ne, $gt, $gte, $lt, $lte, and $exists operators.
CREATE OR REPLACE FUNCTION octo.metadata_matches(doc_meta JSONB, filter_meta JSONB)
RETURNS BOOLEAN AS $$
DECLARE
    entry RECORD;
    op_entry RECORD;
    doc_val JSONB;
    has_key BOOLEAN;
    is_op_obj BOOLEAN;
BEGIN
    IF filter_meta IS NULL OR filter_meta = '{}'::jsonb THEN
        RETURN true;
    END IF;
    IF doc_meta IS NULL THEN
        doc_meta := '{}'::jsonb;
    END IF;

    FOR entry IN SELECT key, value FROM jsonb_each(filter_meta) LOOP
        has_key := doc_meta ? entry.key;
        doc_val := doc_meta -> entry.key;
        is_op_obj := jsonb_typeof(entry.value) = 'object'
            AND EXISTS (SELECT 1 FROM jsonb_object_keys(entry.value) k WHERE left(k, 1) = '$');

        IF NOT is_op_obj THEN
            IF NOT has_key OR doc_val <> entry.value THEN
                RETURN false;
            END IF;
        ELSE
            FOR op_entry IN SELECT key AS op, value AS operand FROM jsonb_each(entry.value) LOOP
                IF op_entry.op = '$exists' THEN
                    IF jsonb_typeof(op_entry.operand) <> 'boolean' THEN
                        RETURN false;
                    END IF;
                    IF has_key <> (op_entry.operand)::boolean THEN
                        RETURN false;
                    END IF;
                ELSIF op_entry.op = '$ne' THEN
                    IF has_key AND doc_val = op_entry.operand THEN
                        RETURN false;
                    END IF;
                ELSIF op_entry.op = '$in' THEN
                    IF NOT has_key OR jsonb_typeof(op_entry.operand) <> 'array' OR NOT EXISTS (
                        SELECT 1 FROM jsonb_array_elements(op_entry.operand) el WHERE el = doc_val
                    ) THEN
                        RETURN false;
                    END IF;
                ELSIF op_entry.op IN ('$gt', '$gte', '$lt', '$lte') THEN
                    IF NOT has_key OR doc_val IS NULL OR jsonb_typeof(doc_val) = 'null' THEN
                        RETURN false;
                    END IF;
                    IF jsonb_typeof(doc_val) = 'number' AND jsonb_typeof(op_entry.operand) = 'number' THEN
                        IF (op_entry.op = '$gt' AND NOT ((doc_val::text)::numeric > (op_entry.operand::text)::numeric))
                           OR (op_entry.op = '$gte' AND NOT ((doc_val::text)::numeric >= (op_entry.operand::text)::numeric))
                           OR (op_entry.op = '$lt' AND NOT ((doc_val::text)::numeric < (op_entry.operand::text)::numeric))
                           OR (op_entry.op = '$lte' AND NOT ((doc_val::text)::numeric <= (op_entry.operand::text)::numeric)) THEN
                            RETURN false;
                        END IF;
                    ELSIF jsonb_typeof(doc_val) = 'string' AND jsonb_typeof(op_entry.operand) = 'string' THEN
                        IF (op_entry.op = '$gt' AND NOT ((doc_meta ->> entry.key) > (op_entry.operand #>> '{}')))
                           OR (op_entry.op = '$gte' AND NOT ((doc_meta ->> entry.key) >= (op_entry.operand #>> '{}')))
                           OR (op_entry.op = '$lt' AND NOT ((doc_meta ->> entry.key) < (op_entry.operand #>> '{}')))
                           OR (op_entry.op = '$lte' AND NOT ((doc_meta ->> entry.key) <= (op_entry.operand #>> '{}'))) THEN
                            RETURN false;
                        END IF;
                    ELSE
                        RETURN false;
                    END IF;
                ELSE
                    RETURN false;
                END IF;
            END LOOP;
        END IF;
    END LOOP;

    RETURN true;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

GRANT EXECUTE ON FUNCTION octo.metadata_matches(JSONB, JSONB) TO authenticated;

-- 7. ParadeDB BM25 lexical arm helper (dynamic SQL so it compiles cleanly on
--    clusters without pg_search, and gated by workspace membership + scope fence).
CREATE OR REPLACE FUNCTION octo.search_chunks_bm25(
    target_workspace UUID,
    query_text TEXT,
    max_hits INT DEFAULT 40,
    allowed_chunk_ids UUID[] DEFAULT NULL
)
RETURNS TABLE (chunk_id UUID, lexical_score FLOAT) AS $$
DECLARE
    cleaned TEXT;
BEGIN
    IF NOT (
        (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = session_user)
        OR (octo.is_workspace_member(target_workspace)
            AND (octo.current_workspace_id() IS NULL
                 OR octo.current_workspace_id() = target_workspace))
    ) THEN
        RETURN;
    END IF;
    IF to_regclass('octo.idx_chunks_bm25') IS NULL THEN
        RETURN;
    END IF;
    cleaned := trim(regexp_replace(coalesce(query_text, ''), '[^A-Za-z0-9]+', ' ', 'g'));
    IF cleaned = '' THEN
        RETURN;
    END IF;
    BEGIN
        RETURN QUERY EXECUTE
            'SELECT c.id AS chunk_id, paradedb.score(c.id)::float AS lexical_score
             FROM octo.chunks c
             WHERE c.workspace_id = $1
               AND c.content @@@ $2
               AND ($4::uuid[] IS NULL OR c.id = ANY($4))
             ORDER BY lexical_score DESC, c.id
             LIMIT $3'
            USING target_workspace, cleaned, max_hits, allowed_chunk_ids;
    EXCEPTION WHEN OTHERS THEN
        RETURN;
    END;
END;
$$ LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = octo, public, pg_temp;

GRANT EXECUTE ON FUNCTION octo.search_chunks_bm25(UUID, TEXT, INT, UUID[]) TO authenticated;

-- 8. Update vector-only match_chunks to `halfvec(1024)`.
DROP FUNCTION IF EXISTS octo.match_chunks(UUID, halfvec, INT, FLOAT);

CREATE OR REPLACE FUNCTION octo.match_chunks(
    target_workspace UUID,
    query_embedding halfvec(1024),
    match_count INT DEFAULT 10,
    min_similarity FLOAT DEFAULT 0.0
)
RETURNS TABLE (
    chunk_id UUID,
    document_version_id UUID,
    content TEXT,
    chunk_index INT,
    similarity FLOAT,
    model TEXT,
    model_version TEXT,
    chunker TEXT
) AS $$
    SELECT
        c.id,
        c.document_version_id,
        c.content,
        c.chunk_index,
        1 - (e.embedding <=> query_embedding) AS similarity,
        cfg.model,
        cfg.model_version,
        cfg.chunker
    FROM octo.embeddings e
    JOIN octo.chunks c ON c.id = e.chunk_id
    JOIN octo.embedding_configs cfg ON cfg.id = e.config_id
    WHERE e.workspace_id = target_workspace
      AND 1 - (e.embedding <=> query_embedding) >= min_similarity
    ORDER BY e.embedding <=> query_embedding
    LIMIT match_count;
$$ LANGUAGE sql STABLE;

GRANT EXECUTE ON FUNCTION octo.match_chunks(UUID, halfvec, INT, FLOAT) TO authenticated;

-- 9. Upgraded hybrid retrieval (`halfvec(1024)`) with collections, structured
--    metadata, modality, similarity/score thresholds, dual embedding spaces,
--    and ParadeDB BM25 when present (falling back cleanly to `content_tsv`).
DROP FUNCTION IF EXISTS octo.match_chunks_hybrid(UUID, halfvec, TEXT, INT, UUID[], TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION octo.match_chunks_hybrid(
    target_workspace UUID,
    query_embedding halfvec(1024),
    query_text TEXT,
    match_count INT DEFAULT 10,
    filter_document_ids UUID[] DEFAULT NULL,
    filter_title_prefix TEXT DEFAULT NULL,
    filter_latest_only BOOLEAN DEFAULT false,
    filter_collection TEXT DEFAULT NULL,
    filter_collections TEXT[] DEFAULT NULL,
    filter_metadata JSONB DEFAULT NULL,
    filter_modality TEXT DEFAULT NULL,
    min_similarity FLOAT DEFAULT NULL,
    min_score FLOAT DEFAULT NULL,
    target_space TEXT DEFAULT 'text'
)
RETURNS TABLE (
    chunk_id UUID,
    document_version_id UUID,
    document_id UUID,
    title TEXT,
    collection TEXT,
    metadata JSONB,
    version_number INT,
    page INT,
    modality TEXT,
    media_file_id UUID,
    locator JSONB,
    content TEXT,
    chunk_index INT,
    similarity FLOAT,
    lexical_score FLOAT,
    score FLOAT,
    model TEXT,
    model_version TEXT,
    chunker TEXT
) AS $$
    WITH gate AS (
        SELECT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = session_user)
            OR (octo.is_workspace_member(target_workspace)
                AND (octo.current_workspace_id() IS NULL
                     OR octo.current_workspace_id() = target_workspace)) AS allowed
    ),
    params AS (
        SELECT (filter_document_ids IS NOT NULL
                OR filter_title_prefix IS NOT NULL
                OR coalesce(filter_latest_only, false)
                OR filter_collection IS NOT NULL
                OR filter_collections IS NOT NULL
                OR (filter_metadata IS NOT NULL AND filter_metadata <> '{}'::jsonb)
                OR filter_modality IS NOT NULL) AS filtered,
               coalesce(target_space, 'text') AS space,
               (to_regclass('octo.idx_chunks_bm25') IS NOT NULL) AS use_bm25
    ),
    probe AS MATERIALIZED (
        SELECT c.id AS chunk_id
        FROM octo.documents d
        JOIN octo.document_versions v ON v.document_id = d.id
        JOIN octo.chunks c ON c.document_version_id = v.id
        WHERE d.workspace_id = target_workspace
          AND (SELECT filtered FROM params)
          AND (filter_document_ids IS NULL OR d.id = ANY(filter_document_ids))
          AND (filter_title_prefix IS NULL
               OR left(d.title, length(filter_title_prefix)) = filter_title_prefix)
          AND (filter_collection IS NULL OR d.collection = filter_collection)
          AND (filter_collections IS NULL OR d.collection = ANY(filter_collections))
          AND (filter_metadata IS NULL OR octo.metadata_matches(d.metadata, filter_metadata))
          AND (filter_modality IS NULL OR c.modality = filter_modality)
          AND (NOT coalesce(filter_latest_only, false)
               OR v.version_number = (SELECT max(v2.version_number)
                                      FROM octo.document_versions v2
                                      WHERE v2.document_id = v.document_id))
        LIMIT 2000
    ),
    mode AS (
        SELECT CASE
                   WHEN NOT (SELECT filtered FROM params) THEN 'all'
                   WHEN (SELECT count(*) FROM probe) < 2000 THEN 'few'
                   ELSE 'many'
               END AS m
    ),
    vec_all AS (
        SELECT e.chunk_id, e.config_id AS emb_config_id, 1 - (e.embedding <=> query_embedding) AS similarity
        FROM octo.embeddings e
        WHERE e.workspace_id = target_workspace
          AND e.embedding_space = (SELECT space FROM params)
          AND (SELECT m FROM mode) = 'all'
          AND (min_similarity IS NULL OR 1 - (e.embedding <=> query_embedding) >= min_similarity)
        ORDER BY e.embedding <=> query_embedding
        LIMIT match_count * 4
    ),
    vec_few AS (
        SELECT e.chunk_id, e.config_id AS emb_config_id, 1 - (e.embedding <=> query_embedding) AS similarity
        FROM probe p
        JOIN octo.embeddings e ON e.chunk_id = p.chunk_id
        WHERE e.workspace_id = target_workspace
          AND e.embedding_space = (SELECT space FROM params)
          AND (SELECT m FROM mode) = 'few'
          AND (min_similarity IS NULL OR 1 - (e.embedding <=> query_embedding) >= min_similarity)
        ORDER BY (e.embedding <=> query_embedding) + 0
        LIMIT match_count * 4
    ),
    vec_many AS MATERIALIZED (
        SELECT e.chunk_id, e.config_id AS emb_config_id, 1 - (e.embedding <=> query_embedding) AS similarity
        FROM octo.embeddings e
        WHERE e.workspace_id = target_workspace
          AND e.embedding_space = (SELECT space FROM params)
          AND (SELECT m FROM mode) = 'many'
          AND (min_similarity IS NULL OR 1 - (e.embedding <=> query_embedding) >= min_similarity)
          AND coalesce((
                SELECT (filter_document_ids IS NULL OR d.id = ANY(filter_document_ids))
                  AND (filter_title_prefix IS NULL
                       OR left(d.title, length(filter_title_prefix)) = filter_title_prefix)
                  AND (filter_collection IS NULL OR d.collection = filter_collection)
                  AND (filter_collections IS NULL OR d.collection = ANY(filter_collections))
                  AND (filter_metadata IS NULL OR octo.metadata_matches(d.metadata, filter_metadata))
                  AND (filter_modality IS NULL OR c.modality = filter_modality)
                  AND (NOT coalesce(filter_latest_only, false)
                       OR v.version_number = (SELECT max(v2.version_number)
                                              FROM octo.document_versions v2
                                              WHERE v2.document_id = v.document_id))
                FROM octo.chunks c
                JOIN octo.document_versions v ON v.id = c.document_version_id
                JOIN octo.documents d ON d.id = v.document_id
                WHERE c.id = e.chunk_id), false)
        ORDER BY e.embedding <=> query_embedding
        LIMIT match_count * 4
    ),
    vec_exact AS (
        SELECT e.chunk_id, e.config_id AS emb_config_id, 1 - (e.embedding <=> query_embedding) AS similarity
        FROM octo.documents d
        JOIN octo.document_versions v ON v.document_id = d.id
        JOIN octo.chunks c ON c.document_version_id = v.id
        JOIN octo.embeddings e ON e.chunk_id = c.id
        WHERE d.workspace_id = target_workspace
          AND e.embedding_space = (SELECT space FROM params)
          AND (SELECT m FROM mode) = 'many'
          AND (SELECT count(*) FROM vec_many) < match_count * 4
          AND (min_similarity IS NULL OR 1 - (e.embedding <=> query_embedding) >= min_similarity)
          AND (filter_document_ids IS NULL OR d.id = ANY(filter_document_ids))
          AND (filter_title_prefix IS NULL
               OR left(d.title, length(filter_title_prefix)) = filter_title_prefix)
          AND (filter_collection IS NULL OR d.collection = filter_collection)
          AND (filter_collections IS NULL OR d.collection = ANY(filter_collections))
          AND (filter_metadata IS NULL OR octo.metadata_matches(d.metadata, filter_metadata))
          AND (filter_modality IS NULL OR c.modality = filter_modality)
          AND (NOT coalesce(filter_latest_only, false)
               OR v.version_number = (SELECT max(v2.version_number)
                                      FROM octo.document_versions v2
                                      WHERE v2.document_id = v.document_id))
        ORDER BY (e.embedding <=> query_embedding) + 0
        LIMIT match_count * 4
    ),
    vec_raw AS (
        SELECT * FROM vec_all
        UNION ALL SELECT * FROM vec_few
        UNION ALL SELECT * FROM vec_many
        WHERE (SELECT count(*) FROM vec_many) >= match_count * 4
        UNION ALL SELECT * FROM vec_exact
    ),
    vec_ranked AS (
        SELECT chunk_id, emb_config_id, similarity::float AS similarity,
               row_number() OVER (ORDER BY similarity DESC, chunk_id) AS rank
        FROM vec_raw
    ),
    query_lexemes AS (
        SELECT string_agg(quote_literal(lexeme), ' | ') AS tsq
        FROM unnest(
            to_tsvector(
                'english',
                regexp_replace(coalesce(query_text, ''), '[^A-Za-z0-9]+', ' ', 'g')
            )
        ) AS t(lexeme, positions, weights)
    ),
    query_tsq AS (
        SELECT to_tsquery('english', NULLIF(tsq, '')) AS tsq FROM query_lexemes
    ),
    lex_bm25_wide AS (
        SELECT b.chunk_id, b.lexical_score
        FROM octo.search_chunks_bm25(target_workspace, query_text, GREATEST(match_count * 8, 80), NULL) b
        WHERE (SELECT use_bm25 FROM params)
          AND (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) <> 'few'
    ),
    lex_fts AS (
        SELECT c.id AS chunk_id, ts_rank(c.content_tsv, q.tsq)::float AS lexical_score
        FROM octo.chunks c
        CROSS JOIN query_tsq q
        WHERE NOT (SELECT use_bm25 FROM params)
          AND (SELECT space FROM params) = 'text'
          AND c.workspace_id = target_workspace
          AND (SELECT m FROM mode) <> 'few'
          AND q.tsq IS NOT NULL
          AND c.content_tsv @@ q.tsq
        ORDER BY lexical_score DESC, c.id
    ),
    lex_hits AS (
        SELECT * FROM lex_bm25_wide
        UNION ALL
        SELECT * FROM lex_fts
    ),
    lex_all AS (
        SELECT * FROM lex_hits
        WHERE (SELECT m FROM mode) = 'all'
        LIMIT match_count * 4
    ),
    -- In 'few' mode, scope BM25 directly to the probed chunk IDs so documents
    -- outside the filter (e.g. another collection) can never crowd out matches.
    lex_few AS (
        SELECT h.chunk_id, h.lexical_score
        FROM (
            SELECT b.chunk_id, b.lexical_score
            FROM octo.search_chunks_bm25(
                target_workspace,
                query_text,
                match_count * 4,
                ARRAY(SELECT chunk_id FROM probe)
            ) b
            WHERE (SELECT use_bm25 FROM params)
              AND (SELECT space FROM params) = 'text'
              AND (SELECT m FROM mode) = 'few'
            UNION ALL
            SELECT c.id AS chunk_id, ts_rank(c.content_tsv, q.tsq)::float AS lexical_score
            FROM probe p
            JOIN octo.chunks c ON c.id = p.chunk_id
            CROSS JOIN query_tsq q
            WHERE NOT (SELECT use_bm25 FROM params)
              AND (SELECT space FROM params) = 'text'
              AND (SELECT m FROM mode) = 'few'
              AND q.tsq IS NOT NULL
              AND c.content_tsv @@ q.tsq
        ) h
        ORDER BY h.lexical_score DESC, h.chunk_id
        LIMIT match_count * 4
    ),
    lex_many AS (
        SELECT h.* FROM lex_hits h
        WHERE (SELECT m FROM mode) = 'many'
          AND coalesce((
                SELECT (filter_document_ids IS NULL OR d.id = ANY(filter_document_ids))
                  AND (filter_title_prefix IS NULL
                       OR left(d.title, length(filter_title_prefix)) = filter_title_prefix)
                  AND (filter_collection IS NULL OR d.collection = filter_collection)
                  AND (filter_collections IS NULL OR d.collection = ANY(filter_collections))
                  AND (filter_metadata IS NULL OR octo.metadata_matches(d.metadata, filter_metadata))
                  AND (filter_modality IS NULL OR c.modality = filter_modality)
                  AND (NOT coalesce(filter_latest_only, false)
                       OR v.version_number = (SELECT max(v2.version_number)
                                              FROM octo.document_versions v2
                                              WHERE v2.document_id = v.document_id))
                FROM octo.chunks c
                JOIN octo.document_versions v ON v.id = c.document_version_id
                JOIN octo.documents d ON d.id = v.document_id
                WHERE c.id = h.chunk_id), false)
        LIMIT match_count * 4
    ),
    lex_raw AS (
        SELECT * FROM lex_all
        UNION ALL SELECT * FROM lex_few
        UNION ALL SELECT * FROM lex_many
    ),
    lex_ranked AS (
        SELECT chunk_id, lexical_score,
               row_number() OVER (ORDER BY lexical_score DESC, chunk_id) AS rank
        FROM lex_raw
    ),
    fused AS (
        SELECT
            coalesce(v.chunk_id, l.chunk_id) AS chunk_id,
            v.emb_config_id,
            v.similarity,
            l.lexical_score,
            (CASE WHEN v.rank IS NOT NULL THEN 1.0 / (60 + v.rank) ELSE 0 END
           + CASE WHEN l.rank IS NOT NULL THEN 1.0 / (60 + l.rank) ELSE 0 END)::float AS score
        FROM vec_ranked v
        FULL OUTER JOIN lex_ranked l ON l.chunk_id = v.chunk_id
    ),
    scored AS (
        SELECT
            f.chunk_id,
            f.emb_config_id,
            CASE
                WHEN min_similarity IS NULL THEN f.similarity
                ELSE coalesce(
                    f.similarity,
                    (SELECT (1 - (e2.embedding <=> query_embedding))::float
                     FROM octo.embeddings e2
                     WHERE e2.chunk_id = f.chunk_id
                       AND e2.embedding_space = (SELECT space FROM params)
                     LIMIT 1)
                )
            END AS similarity,
            f.lexical_score,
            f.score
        FROM fused f
    )
    SELECT
        c.id,
        c.document_version_id,
        dv.document_id,
        d.title,
        d.collection,
        d.metadata,
        dv.version_number,
        c.page,
        c.modality,
        c.media_file_id,
        c.locator,
        c.content,
        c.chunk_index,
        s.similarity,
        s.lexical_score,
        s.score,
        cfg.model,
        cfg.model_version,
        cfg.chunker
    FROM scored s
    JOIN octo.chunks c ON c.id = s.chunk_id
    JOIN octo.document_versions dv ON dv.id = c.document_version_id
    JOIN octo.documents d ON d.id = dv.document_id
    JOIN octo.embedding_configs cfg ON cfg.id = coalesce(s.emb_config_id, c.config_id)
    WHERE (SELECT allowed FROM gate)
      AND (min_similarity IS NULL OR s.similarity >= min_similarity)
      AND (min_score IS NULL OR s.score >= min_score)
    ORDER BY s.score DESC, c.id
    LIMIT match_count;
$$ LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = octo, public, pg_temp
SET hnsw.iterative_scan = relaxed_order
SET hnsw.max_scan_tuples = 2000;

GRANT EXECUTE ON FUNCTION octo.match_chunks_hybrid(
    UUID, halfvec, TEXT, INT, UUID[], TEXT, BOOLEAN, TEXT, TEXT[], JSONB, TEXT, FLOAT, FLOAT, TEXT
) TO authenticated;

-- 10. Extend match_linked_chunks (`halfvec(1024)`) with collection/metadata/modality/threshold/space filters.
DROP FUNCTION IF EXISTS octo.match_linked_chunks(UUID, halfvec, UUID[], TEXT[], INT, INT, UUID[], TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION octo.match_linked_chunks(
    target_workspace UUID,
    query_embedding halfvec(1024),
    seed_documents UUID[],
    relations TEXT[] DEFAULT NULL,
    hops INT DEFAULT 1,
    match_count INT DEFAULT 10,
    filter_document_ids UUID[] DEFAULT NULL,
    filter_title_prefix TEXT DEFAULT NULL,
    filter_latest_only BOOLEAN DEFAULT false,
    filter_collection TEXT DEFAULT NULL,
    filter_collections TEXT[] DEFAULT NULL,
    filter_metadata JSONB DEFAULT NULL,
    filter_modality TEXT DEFAULT NULL,
    min_similarity FLOAT DEFAULT NULL,
    target_space TEXT DEFAULT 'text'
)
RETURNS TABLE (
    chunk_id UUID,
    document_version_id UUID,
    document_id UUID,
    title TEXT,
    collection TEXT,
    metadata JSONB,
    version_number INT,
    page INT,
    modality TEXT,
    media_file_id UUID,
    locator JSONB,
    content TEXT,
    chunk_index INT,
    similarity FLOAT,
    links INT,
    linked_from UUID[],
    model TEXT,
    model_version TEXT,
    chunker TEXT
) AS $$
    WITH gate AS (
        SELECT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = session_user)
            OR (octo.is_workspace_member(target_workspace)
                AND (octo.current_workspace_id() IS NULL
                     OR octo.current_workspace_id() = target_workspace)) AS allowed
    ),
    edges AS (
        SELECT l.from_document_id AS a, l.to_document_id AS b
        FROM octo.document_links l
        WHERE l.workspace_id = target_workspace
          AND (relations IS NULL OR l.relation = ANY(relations))
        UNION ALL
        SELECT l.to_document_id, l.from_document_id
        FROM octo.document_links l
        WHERE l.workspace_id = target_workspace
          AND (relations IS NULL OR l.relation = ANY(relations))
    ),
    hop1 AS (
        SELECT e.b AS document_id, e.a AS via
        FROM edges e
        WHERE e.a = ANY(seed_documents)
          AND NOT e.b = ANY(seed_documents)
    ),
    hop2 AS (
        SELECT e.b AS document_id, h.via
        FROM hop1 h
        JOIN edges e ON e.a = h.document_id
        WHERE hops >= 2
          AND NOT e.b = ANY(seed_documents)
          AND e.b <> h.document_id
    ),
    reached AS (
        SELECT r.document_id, count(*)::int AS links, array_agg(DISTINCT r.via) AS linked_from
        FROM (SELECT * FROM hop1 UNION ALL SELECT * FROM hop2) r
        JOIN octo.documents d ON d.id = r.document_id
        WHERE (filter_document_ids IS NULL OR d.id = ANY(filter_document_ids))
          AND (filter_title_prefix IS NULL
               OR left(d.title, length(filter_title_prefix)) = filter_title_prefix)
          AND (filter_collection IS NULL OR d.collection = filter_collection)
          AND (filter_collections IS NULL OR d.collection = ANY(filter_collections))
          AND (filter_metadata IS NULL OR octo.metadata_matches(d.metadata, filter_metadata))
        GROUP BY r.document_id
    ),
    best AS (
        SELECT r.document_id, r.links, r.linked_from, b.chunk_id, b.emb_config_id, b.similarity
        FROM reached r
        CROSS JOIN LATERAL (
            SELECT c.id AS chunk_id, e.config_id AS emb_config_id, (1 - (e.embedding <=> query_embedding))::float AS similarity
            FROM octo.document_versions v
            JOIN octo.chunks c ON c.document_version_id = v.id
            JOIN octo.embeddings e ON e.chunk_id = c.id
            WHERE v.document_id = r.document_id
              AND e.embedding_space = coalesce(target_space, 'text')
              AND (filter_modality IS NULL OR c.modality = filter_modality)
              AND (min_similarity IS NULL OR 1 - (e.embedding <=> query_embedding) >= min_similarity)
              AND (NOT coalesce(filter_latest_only, false)
                   OR v.version_number = (SELECT max(v2.version_number)
                                          FROM octo.document_versions v2
                                          WHERE v2.document_id = v.document_id))
            ORDER BY (e.embedding <=> query_embedding) + 0, c.id
            LIMIT 1
        ) b
    )
    SELECT
        c.id,
        c.document_version_id,
        dv.document_id,
        d.title,
        d.collection,
        d.metadata,
        dv.version_number,
        c.page,
        c.modality,
        c.media_file_id,
        c.locator,
        c.content,
        c.chunk_index,
        b.similarity,
        b.links,
        b.linked_from,
        cfg.model,
        cfg.model_version,
        cfg.chunker
    FROM best b
    JOIN octo.chunks c ON c.id = b.chunk_id
    JOIN octo.document_versions dv ON dv.id = c.document_version_id
    JOIN octo.documents d ON d.id = dv.document_id
    JOIN octo.embedding_configs cfg ON cfg.id = b.emb_config_id
    WHERE (SELECT allowed FROM gate)
    ORDER BY b.links DESC, b.similarity DESC, c.id
    LIMIT match_count;
$$ LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = octo, public, pg_temp;

GRANT EXECUTE ON FUNCTION octo.match_linked_chunks(
    UUID, halfvec, UUID[], TEXT[], INT, INT, UUID[], TEXT, BOOLEAN, TEXT, TEXT[], JSONB, TEXT, FLOAT, TEXT
) TO authenticated;
