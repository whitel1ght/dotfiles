\echo hourly MR-base firm=:firm start=:start_at end=:end_at
:explain
SELECT to_char(n.noticed_at, 'YYYY-MM-DD') AS notice_day,
 CAST(extract(hour FROM n.noticed_at) AS integer) AS hour_of_day, count(*) AS cnt
 FROM (SELECT coalesce(e.notice_date, e.created_at) AT TIME ZONE coalesce(CAST(NULL AS text), f.default_timezone) AS noticed_at
 FROM public_v1.court_envelope e JOIN public_v1.firm f ON f.id = e.firm_id
 WHERE e.firm_id = :firm AND e.created_at >= :'start_at'::timestamptz AND e.created_at <= :'end_at'::timestamptz) n GROUP BY 1, 2 ORDER BY 1, 2;
\echo hourly candidate firm=:firm start=:start_at end=:end_at
:explain
SELECT to_char(n.noticed_at, 'YYYY-MM-DD') AS notice_day,
 CAST(extract(hour FROM n.noticed_at) AS integer) AS hour_of_day, count(*) AS cnt
 FROM (SELECT coalesce(e.notice_date, e.created_at) AT TIME ZONE coalesce(CAST(NULL AS text), f.default_timezone) AS noticed_at
 FROM public_v1.court_envelope e JOIN public_v1.firm f ON f.id = e.firm_id
 WHERE e.firm_id = :firm AND e.created_at >= :'start_at'::timestamptz AND e.created_at <= :'end_at'::timestamptz AND e.via_ecfx_track IS NOT TRUE AND e.via_ecfx_retrieve IS NOT TRUE) n GROUP BY 1, 2 ORDER BY 1, 2;
