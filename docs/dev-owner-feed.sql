-- Isolated Dev database only. Scheduler heartbeat remains separately constrained.
CREATE TABLE IF NOT EXISTS connect_dev_probe.owner_feed (
 id text PRIMARY KEY CHECK (id='owner-feed'), received_at timestamptz NOT NULL,
 source_count int NOT NULL, receipt_count int NOT NULL, last_background_at timestamptz
);
GRANT SELECT,INSERT,UPDATE ON connect_dev_probe.owner_feed TO bowchika_cloudflare_dashboard;
