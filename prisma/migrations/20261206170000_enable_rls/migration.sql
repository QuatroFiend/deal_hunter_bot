-- Close Supabase Data API (anon / authenticated roles) access to bot tables.
-- No policies are created on purpose: RLS without policies denies everything
-- to those roles. The bot connects as the table owner (postgres), which
-- bypasses RLS, so Prisma keeps working.
ALTER TABLE "trackers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "listings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tracker_matches" ENABLE ROW LEVEL SECURITY;
