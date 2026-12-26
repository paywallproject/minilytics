-- What a visitor has spent (the Users tab, the live view) read every payment of the site, for each visitor shown.
CREATE INDEX IF NOT EXISTS payments_visitor ON payments (site_id, visitor_id);
