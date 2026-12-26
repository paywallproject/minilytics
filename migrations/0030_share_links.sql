-- A private share link (/share/<share_key>) opens the dashboard without logging in. NULL = no link.
ALTER TABLE sites ADD COLUMN share_key TEXT;
-- 1 = the link also shows revenue and individual readers. Off, it shows traffic totals only.
ALTER TABLE sites ADD COLUMN share_details INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS sites_share_key ON sites(share_key) WHERE share_key IS NOT NULL;
