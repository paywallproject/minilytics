-- The dashboard's biggest reads, answered from an index alone instead of fetching every row: on a busy site one
-- dashboard load took ~4s of database time, enough for D1 to turn queries away as overloaded.

-- Visitors per site and day (the site list). Replaces sessions_site_time, whose columns it starts with.
CREATE INDEX IF NOT EXISTS sessions_site_time_visitor ON sessions (site_id, started_at, visitor_id);
DROP INDEX IF EXISTS sessions_site_time;

-- Pages, goals and exit links: only that type's events, not every event in the period.
CREATE INDEX IF NOT EXISTS events_site_type_time ON events (site_id, type, ts, visitor_id, path, name);

-- Matching a payment to a visitor by email read every visitor of the site.
CREATE INDEX IF NOT EXISTS visitors_email ON visitors (site_id, email) WHERE email IS NOT NULL;
