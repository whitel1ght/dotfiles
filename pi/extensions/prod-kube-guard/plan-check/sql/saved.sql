\echo saved MR-base firm=:firm start=:all_from end=:end_at
:explain
WITH docs AS MATERIALIZED (
              SELECT d.envelope_id FROM public_v1.court_document d
               WHERE d.firm_id = :firm AND d.created_at >= :'all_from'::timestamptz AND d.created_at < :'end_at'::timestamptz
                 ),
previous_docs AS MATERIALIZED (
              SELECT d.envelope_id FROM public_v1.court_document d
               WHERE d.firm_id = :firm AND d.created_at >= :'all_from'::timestamptz AND d.created_at < :'all_from'::timestamptz
                 ),
per_case AS (
              SELECT e.case_id, count(*) AS documents
                FROM docs docs JOIN public_v1.court_envelope e ON e.id = docs.envelope_id AND e.firm_id = :firm
               WHERE e.case_id IS NOT NULL
               GROUP BY e.case_id),
            picked AS (
              SELECT pc.documents, pick.matter_id, pick.practice_group_id, pick.client_id
                FROM per_case pc
               CROSS JOIN LATERAL (
                 SELECT m.id AS matter_id, m.practice_group_id, m.client_id
                   FROM public_v1.case_matter cm
                   JOIN public_v1.matter m ON m.id = cm.matter_id AND m.firm_id = :firm
                  WHERE cm.case_id = pc.case_id
                  ORDER BY m.id LIMIT 1) pick),
            segments AS (
              SELECT picked.matter_id AS segment_id, sum(picked.documents) AS documents
                FROM picked picked
               WHERE picked.matter_id IS NOT NULL
               GROUP BY picked.matter_id),
previous_per_case AS (
              SELECT e.case_id, count(*) AS documents
                FROM previous_docs docs JOIN public_v1.court_envelope e ON e.id = docs.envelope_id AND e.firm_id = :firm
               WHERE e.case_id IS NOT NULL
               GROUP BY e.case_id),
            previous_picked AS (
              SELECT pc.documents, pick.matter_id, pick.practice_group_id, pick.client_id
                FROM previous_per_case pc
               CROSS JOIN LATERAL (
                 SELECT m.id AS matter_id, m.practice_group_id, m.client_id
                   FROM public_v1.case_matter cm
                   JOIN public_v1.matter m ON m.id = cm.matter_id AND m.firm_id = :firm
                  WHERE cm.case_id = pc.case_id
                  ORDER BY m.id LIMIT 1) pick),
            previous_segments AS (
              SELECT picked.matter_id AS segment_id, sum(picked.documents) AS documents
                FROM previous_picked picked
               WHERE picked.matter_id IS NOT NULL
               GROUP BY picked.matter_id),
ranked AS (
              SELECT seg.segment_id, seg.documents,
                     coalesce(s.name, '') AS name, coalesce(s.reference_id, '') AS reference_id
                FROM segments seg
                LEFT JOIN public_v1.matter s ON s.id = seg.segment_id AND s.firm_id = :firm
               ORDER BY seg.documents DESC, coalesce(s.name, '') COLLATE "C", seg.segment_id
               FETCH FIRST (10) ROWS ONLY),
            totals AS (
              SELECT (SELECT count(*) FROM docs) AS documents,
                     (SELECT coalesce(sum(documents), 0) FROM segments) AS attributed,
                     (SELECT count(*) FROM previous_docs) AS previous_documents,
                     (SELECT coalesce(sum(documents), 0) FROM previous_segments) AS previous_attributed)
            SELECT t.documents, t.attributed, t.previous_documents, t.previous_attributed,
                   r.segment_id, r.documents, r.name, r.reference_id, coalesce(p.documents, 0)
              FROM totals t
              LEFT JOIN ranked r ON true
              LEFT JOIN previous_segments p ON p.segment_id = r.segment_id
             ORDER BY r.documents DESC, r.name COLLATE "C", r.segment_id;
\echo saved candidate firm=:firm start=:all_from end=:end_at
:explain
WITH docs AS MATERIALIZED (
              SELECT d.envelope_id FROM public_v1.court_document d
               WHERE d.firm_id = :firm AND d.created_at >= :'all_from'::timestamptz AND d.created_at < :'end_at'::timestamptz
                 AND NOT EXISTS (SELECT 1 FROM public_v1.court_envelope src WHERE src.firm_id = :firm AND src.id = d.envelope_id AND (src.via_ecfx_track IS TRUE OR src.via_ecfx_retrieve IS TRUE))),
previous_docs AS MATERIALIZED (
              SELECT d.envelope_id FROM public_v1.court_document d
               WHERE d.firm_id = :firm AND d.created_at >= :'all_from'::timestamptz AND d.created_at < :'all_from'::timestamptz
                 AND NOT EXISTS (SELECT 1 FROM public_v1.court_envelope src WHERE src.firm_id = :firm AND src.id = d.envelope_id AND (src.via_ecfx_track IS TRUE OR src.via_ecfx_retrieve IS TRUE))),
per_case AS (
              SELECT e.case_id, count(*) AS documents
                FROM docs docs JOIN public_v1.court_envelope e ON e.id = docs.envelope_id AND e.firm_id = :firm
               WHERE e.case_id IS NOT NULL
               GROUP BY e.case_id),
            picked AS (
              SELECT pc.documents, pick.matter_id, pick.practice_group_id, pick.client_id
                FROM per_case pc
               CROSS JOIN LATERAL (
                 SELECT m.id AS matter_id, m.practice_group_id, m.client_id
                   FROM public_v1.case_matter cm
                   JOIN public_v1.matter m ON m.id = cm.matter_id AND m.firm_id = :firm
                  WHERE cm.case_id = pc.case_id
                  ORDER BY m.id LIMIT 1) pick),
            segments AS (
              SELECT picked.matter_id AS segment_id, sum(picked.documents) AS documents
                FROM picked picked
               WHERE picked.matter_id IS NOT NULL
               GROUP BY picked.matter_id),
previous_per_case AS (
              SELECT e.case_id, count(*) AS documents
                FROM previous_docs docs JOIN public_v1.court_envelope e ON e.id = docs.envelope_id AND e.firm_id = :firm
               WHERE e.case_id IS NOT NULL
               GROUP BY e.case_id),
            previous_picked AS (
              SELECT pc.documents, pick.matter_id, pick.practice_group_id, pick.client_id
                FROM previous_per_case pc
               CROSS JOIN LATERAL (
                 SELECT m.id AS matter_id, m.practice_group_id, m.client_id
                   FROM public_v1.case_matter cm
                   JOIN public_v1.matter m ON m.id = cm.matter_id AND m.firm_id = :firm
                  WHERE cm.case_id = pc.case_id
                  ORDER BY m.id LIMIT 1) pick),
            previous_segments AS (
              SELECT picked.matter_id AS segment_id, sum(picked.documents) AS documents
                FROM previous_picked picked
               WHERE picked.matter_id IS NOT NULL
               GROUP BY picked.matter_id),
ranked AS (
              SELECT seg.segment_id, seg.documents,
                     coalesce(s.name, '') AS name, coalesce(s.reference_id, '') AS reference_id
                FROM segments seg
                LEFT JOIN public_v1.matter s ON s.id = seg.segment_id AND s.firm_id = :firm
               ORDER BY seg.documents DESC, coalesce(s.name, '') COLLATE "C", seg.segment_id
               FETCH FIRST (10) ROWS ONLY),
            totals AS (
              SELECT (SELECT count(*) FROM docs) AS documents,
                     (SELECT coalesce(sum(documents), 0) FROM segments) AS attributed,
                     (SELECT count(*) FROM previous_docs) AS previous_documents,
                     (SELECT coalesce(sum(documents), 0) FROM previous_segments) AS previous_attributed)
            SELECT t.documents, t.attributed, t.previous_documents, t.previous_attributed,
                   r.segment_id, r.documents, r.name, r.reference_id, coalesce(p.documents, 0)
              FROM totals t
              LEFT JOIN ranked r ON true
              LEFT JOIN previous_segments p ON p.segment_id = r.segment_id
             ORDER BY r.documents DESC, r.name COLLATE "C", r.segment_id;
