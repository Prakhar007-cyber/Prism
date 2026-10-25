-- Each experiment gets its own salt at creation, so stopping and restarting an experiment keeps
-- every unit in the same variant (re-randomizing would contaminate the results).
ALTER TABLE experiments ADD COLUMN salt text NOT NULL DEFAULT substr(md5(random()::text), 1, 12);
-- Expected traffic for duration estimates (units per day); optional.
ALTER TABLE experiments ADD COLUMN daily_traffic int;
