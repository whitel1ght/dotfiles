\echo documents MR-base firm=:firm start=:start_at end=:end_at
:explain
SELECT date_trunc('day', timestamp :'end_at' - (intervalNumber * interval '1 day')) AS time_interval,
 COALESCE(cnt, 0) AS cnt FROM (SELECT * FROM generate_series(0, :days)) m(intervalNumber)
 LEFT JOIN (SELECT date_trunc('day', counted.created_at) AS time_interval, count(id) AS cnt
 FROM public_v1.court_document counted WHERE counted.firm_id = :firm
 AND counted.created_at >= timestamp :'start_at' AND counted.created_at <= timestamp :'end_at'
 GROUP BY date_trunc('day', counted.created_at)) grp ON grp.time_interval = date_trunc('day', timestamp :'end_at' - (m.intervalNumber * interval '1 day'));
\echo documents candidate firm=:firm start=:start_at end=:end_at
:explain
SELECT date_trunc('day', timestamp :'end_at' - (intervalNumber * interval '1 day')) AS time_interval,
 COALESCE(cnt, 0) AS cnt FROM (SELECT * FROM generate_series(0, :days)) m(intervalNumber)
 LEFT JOIN (SELECT date_trunc('day', counted.created_at) AS time_interval, count(*) AS cnt
 FROM public_v1.court_document counted WHERE counted.firm_id = :firm
 AND counted.created_at >= timestamp :'start_at' AND counted.created_at <= timestamp :'end_at' AND NOT EXISTS (SELECT 1 FROM public_v1.court_envelope src WHERE src.firm_id = :firm AND src.id = counted.envelope_id AND (src.via_ecfx_track IS TRUE OR src.via_ecfx_retrieve IS TRUE))
 GROUP BY date_trunc('day', counted.created_at)) grp ON grp.time_interval = date_trunc('day', timestamp :'end_at' - (m.intervalNumber * interval '1 day'));
