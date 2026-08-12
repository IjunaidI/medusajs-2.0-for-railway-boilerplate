-- =====================================================================
-- vendor-sync-prune-staging.sql
--
-- Standalone equivalent of ./vendor-sync-prune-staging.ts, for when you
-- want to reclaim the volume NOW without deploying the script.
--
-- Run it in a psql session against the production DB (Railway: the
-- Postgres service -> "Connect" -> psql command). Run it top to bottom;
-- the DO block COMMITs per run, so do NOT wrap this in BEGIN/END.
--
-- Requires Postgres 11+ (COMMIT inside a DO block).
--
-- What it keeps: the newest 3 runs per vendor THAT ACTUALLY HOLD STAGING
-- ROWS, plus every run in a blocking status (fetching/staging/diffing/
-- applying/awaiting_approval) at any age. Everything older loses its
-- staging rows. `vendor_feed_run` itself is never touched.
--
-- TWO THINGS THAT LOOK LIKE DETAIL BUT ARE NOT:
--
--   1. Every query here carries `deleted_at IS NULL`. Every index on
--      these tables is PARTIAL (`... WHERE deleted_at IS NULL`), and
--      Postgres will not use a partial index unless the predicate implies
--      its WHERE clause. Drop it and `WHERE run_id = ...` becomes a Seq
--      Scan of 11 GB, per statement. It cannot miss rows: the partial
--      deleted_at index holds exactly as many entries as the table has
--      rows, so nothing in here is soft-deleted.
--
--   2. Retention ranks over runs that HOLD ROWS, not over all runs. When
--      the feed is failing the newest runs staged nothing, so a plain
--      "keep the newest 3" would retain 3 empty runs and delete
--      everything replayable.
--
-- Check that no run is in flight before you start:
--     SELECT id, vendor_code, status, started_at FROM vendor_feed_run
--      WHERE status IN ('fetching','staging','diffing','applying');
-- =====================================================================

-- ---- 0. Before -------------------------------------------------------
SELECT c.relname AS table,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND c.relname IN ('vendor_feed_staging','vendor_stock_staging')
 ORDER BY pg_total_relation_size(c.oid) DESC;

-- ---- 1. Which runs actually hold staging rows -------------------------
-- One index-only scan (thanks to the deleted_at predicate) rather than a
-- correlated EXISTS per run, which the planner turns into a seq scan.
DROP TABLE IF EXISTS staged_runs;
CREATE TEMP TABLE staged_runs AS
SELECT DISTINCT run_id FROM vendor_feed_staging WHERE deleted_at IS NULL;

CREATE INDEX ON staged_runs (run_id);

-- ---- 2. Decide what to prune ----------------------------------------
-- Change `staged_rn > 3` to keep more or fewer staged runs per vendor.
DROP TABLE IF EXISTS prune_runs;
CREATE TEMP TABLE prune_runs AS
WITH ranked AS (
  SELECT r.id, r.status,
         row_number() OVER (PARTITION BY r.vendor_code ORDER BY r.started_at DESC) AS staged_rn
    FROM vendor_feed_run r
   WHERE r.id IN (SELECT run_id FROM staged_runs)
)
SELECT id
  FROM ranked
 WHERE staged_rn > 3
   AND status NOT IN ('fetching','staging','diffing','applying','awaiting_approval');

-- Sanity check. runs_to_prune should be large; retained_with_rows MUST be
-- non-zero, or you are about to delete everything vendor-sync can replay.
WITH ranked AS (
  SELECT r.id, r.status,
         row_number() OVER (PARTITION BY r.vendor_code ORDER BY r.started_at DESC) AS staged_rn
    FROM vendor_feed_run r
   WHERE r.id IN (SELECT run_id FROM staged_runs)
)
SELECT (SELECT count(*) FROM vendor_feed_run) AS total_runs,
       (SELECT count(*) FROM staged_runs)     AS runs_holding_rows,
       (SELECT count(*) FROM prune_runs)      AS runs_to_prune,
       (SELECT count(*) FROM ranked
         WHERE staged_rn <= 3
            OR status IN ('fetching','staging','diffing','applying','awaiting_approval'))
                                              AS retained_with_rows;

-- ---- 3. Delete, one run per transaction ------------------------------
-- Batched by run_id. Never delete by primary key here: a `WHERE id IN (...)`
-- over millions of ids is what blew the stack in the old bulk-delete path
-- (see utils/truncate-state.ts).
DO $$
DECLARE
  r            record;
  n            bigint;
  total_feed   bigint := 0;
  total_stock  bigint := 0;
  done         int    := 0;
BEGIN
  FOR r IN SELECT id FROM prune_runs LOOP
    DELETE FROM vendor_stock_staging WHERE run_id = r.id AND deleted_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; total_stock := total_stock + n;

    DELETE FROM vendor_feed_staging WHERE run_id = r.id AND deleted_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; total_feed := total_feed + n;

    done := done + 1;
    COMMIT;
    IF done % 25 = 0 THEN
      RAISE NOTICE '% runs pruned — % stock rows, % feed rows so far',
        done, total_stock, total_feed;
    END IF;
  END LOOP;
  RAISE NOTICE 'DONE: % runs — % stock rows, % feed rows deleted',
    done, total_stock, total_feed;
END $$;

-- ---- 4. Return the space to the volume --------------------------------
-- A plain DELETE only marks tuples dead; the files stay their old size and
-- Railway keeps billing for them. VACUUM FULL rewrites each table to hold
-- only the surviving rows, which is why it is cheap here — it takes an
-- ACCESS EXCLUSIVE lock, so vendor sync will block until it finishes.
VACUUM (FULL, ANALYZE) vendor_stock_staging;
VACUUM (FULL, ANALYZE) vendor_feed_staging;

-- ---- 5. After --------------------------------------------------------
SELECT c.relname AS table,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND c.relname IN ('vendor_feed_staging','vendor_stock_staging')
 ORDER BY pg_total_relation_size(c.oid) DESC;

SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size;
