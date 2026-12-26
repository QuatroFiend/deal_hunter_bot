-- Category (from the link) and card layout (from the page) of a tracker.
-- Existing trackers get UNKNOWN; the monitor fills both on the next page it reads successfully.
-- Only adds columns with a default: trackers, listings and matches stay as they are.
ALTER TABLE "trackers" ADD COLUMN "category" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "trackers" ADD COLUMN "catalog_layout" TEXT NOT NULL DEFAULT 'UNKNOWN';
