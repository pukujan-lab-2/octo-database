-- Octo Schema: Slice M1 follow-up — ParadeDB `paradedb` search_path & lexical fallback
--
-- Fixes two post-merge defects in the ParadeDB BM25 path:
--   1. `octo.search_chunks_bm25` now includes `paradedb` in its `search_path`
--      (`octo, paradedb, public, pg_temp`) so unqualified `@@@` resolves when
--      `pg_search` installs its operators in the `paradedb` schema (Postgres
--      ignores nonexistent schemas in `search_path`, keeping stock PG16 green).
--   2. `octo.match_chunks_hybrid` falls back cleanly to filtered Postgres FTS
--      (`content_tsv`) whenever BM25 yields 0 rows (or errors) in `'all'`/`'few'`
--      mode, and mirrors `vec_many` -> `vec_exact` in `'many'` mode so filtered
--      BM25 results below `match_count * 4` backfill from filtered FTS (applying
--      all collection/metadata/modality/latestVersionOnly filters pre-limit and
--      deduplicating by `chunk_id`).
--
-- Fully idempotent (`CREATE OR REPLACE FUNCTION`, no transaction control).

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
SET search_path = octo, paradedb, public, pg_temp;

GRANT EXECUTE ON FUNCTION octo.search_chunks_bm25(UUID, TEXT, INT, UUID[]) TO authenticated;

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
    -- Mode 'all': BM25 first when available; fall back to FTS if BM25 yields 0 rows or errors.
    lex_bm25_all AS MATERIALIZED (
        SELECT b.chunk_id, b.lexical_score
        FROM octo.search_chunks_bm25(target_workspace, query_text, match_count * 4, NULL) b
        WHERE (SELECT use_bm25 FROM params)
          AND (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) = 'all'
    ),
    lex_fts_all AS (
        SELECT c.id AS chunk_id, ts_rank(c.content_tsv, q.tsq)::float AS lexical_score
        FROM octo.chunks c
        CROSS JOIN query_tsq q
        WHERE (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) = 'all'
          AND (NOT (SELECT use_bm25 FROM params) OR NOT EXISTS (SELECT 1 FROM lex_bm25_all))
          AND c.workspace_id = target_workspace
          AND q.tsq IS NOT NULL
          AND c.content_tsv @@ q.tsq
        ORDER BY lexical_score DESC, c.id
        LIMIT match_count * 4
    ),
    lex_all AS (
        SELECT chunk_id, lexical_score, 1 AS src_prio FROM lex_bm25_all
        UNION ALL
        SELECT chunk_id, lexical_score, 2 AS src_prio FROM lex_fts_all
    ),
    -- Mode 'few': scope BM25 to probed chunk IDs; fall back to probe-scoped FTS if BM25 yields 0 rows.
    lex_bm25_few AS MATERIALIZED (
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
    ),
    lex_fts_few AS (
        SELECT c.id AS chunk_id, ts_rank(c.content_tsv, q.tsq)::float AS lexical_score
        FROM probe p
        JOIN octo.chunks c ON c.id = p.chunk_id
        CROSS JOIN query_tsq q
        WHERE (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) = 'few'
          AND (NOT (SELECT use_bm25 FROM params) OR NOT EXISTS (SELECT 1 FROM lex_bm25_few))
          AND q.tsq IS NOT NULL
          AND c.content_tsv @@ q.tsq
        ORDER BY lexical_score DESC, c.id
        LIMIT match_count * 4
    ),
    lex_few AS (
        SELECT chunk_id, lexical_score, 1 AS src_prio FROM lex_bm25_few
        UNION ALL
        SELECT chunk_id, lexical_score, 2 AS src_prio FROM lex_fts_few
    ),
    -- Mode 'many': mirrors vec_many -> vec_exact. Try wide BM25 filtered by document/chunk predicates;
    -- if fewer than match_count * 4 rows qualify (or BM25 is absent/errored), run filtered FTS
    -- applying all filters pre-limit and combine/dedupe cleanly without mixing score scales.
    lex_bm25_many AS MATERIALIZED (
        SELECT b.chunk_id, b.lexical_score
        FROM octo.search_chunks_bm25(target_workspace, query_text, GREATEST(match_count * 8, 80), NULL) b
        WHERE (SELECT use_bm25 FROM params)
          AND (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) = 'many'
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
                WHERE c.id = b.chunk_id), false)
        ORDER BY b.lexical_score DESC, b.chunk_id
        LIMIT match_count * 4
    ),
    lex_fts_fallback AS (
        SELECT c.id AS chunk_id, ts_rank(c.content_tsv, q.tsq)::float AS lexical_score
        FROM octo.documents d
        JOIN octo.document_versions v ON v.document_id = d.id
        JOIN octo.chunks c ON c.document_version_id = v.id
        CROSS JOIN query_tsq q
        WHERE d.workspace_id = target_workspace
          AND (SELECT space FROM params) = 'text'
          AND (SELECT m FROM mode) = 'many'
          AND (NOT (SELECT use_bm25 FROM params) OR (SELECT count(*) FROM lex_bm25_many) < match_count * 4)
          AND q.tsq IS NOT NULL
          AND c.content_tsv @@ q.tsq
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
        ORDER BY lexical_score DESC, c.id
        LIMIT match_count * 4
    ),
    lex_many AS (
        SELECT chunk_id, lexical_score, src_prio
        FROM (
            SELECT chunk_id, lexical_score, 1 AS src_prio
            FROM lex_bm25_many
            UNION ALL
            SELECT f.chunk_id, f.lexical_score, 2 AS src_prio
            FROM lex_fts_fallback f
            WHERE NOT EXISTS (SELECT 1 FROM lex_bm25_many b WHERE b.chunk_id = f.chunk_id)
        ) combined
        ORDER BY src_prio ASC, lexical_score DESC, chunk_id
        LIMIT match_count * 4
    ),
    lex_raw AS (
        SELECT * FROM lex_all
        UNION ALL SELECT * FROM lex_few
        UNION ALL SELECT * FROM lex_many
    ),
    lex_ranked AS (
        SELECT chunk_id, lexical_score,
               row_number() OVER (ORDER BY src_prio ASC, lexical_score DESC, chunk_id) AS rank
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
SET search_path = octo, paradedb, public, pg_temp
SET hnsw.iterative_scan = relaxed_order
SET hnsw.max_scan_tuples = 2000;

GRANT EXECUTE ON FUNCTION octo.match_chunks_hybrid(
    UUID, halfvec, TEXT, INT, UUID[], TEXT, BOOLEAN, TEXT, TEXT[], JSONB, TEXT, FLOAT, FLOAT, TEXT
) TO authenticated;
