-- CreateTable
CREATE TABLE "trackers" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "searchUrl" TEXT NOT NULL,
    "maxPrice" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'STARTING',
    "baselineAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trackers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listings" (
    "id" TEXT NOT NULL,
    "marketplace" TEXT NOT NULL DEFAULT 'avito',
    "external_listing_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "catalog_price" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'RUB',
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "listings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tracker_matches" (
    "id" TEXT NOT NULL,
    "tracker_id" TEXT NOT NULL,
    "listing_id" TEXT NOT NULL,
    "baseline_flag" BOOLEAN NOT NULL DEFAULT false,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "first_seen_position" INTEGER,
    "catalog_time_raw" TEXT,
    "processing_status" TEXT NOT NULL DEFAULT 'NEW',

    CONSTRAINT "tracker_matches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "trackers_key_key" ON "trackers"("key");

-- CreateIndex
CREATE UNIQUE INDEX "listings_marketplace_external_listing_id_key" ON "listings"("marketplace", "external_listing_id");

-- CreateIndex
CREATE INDEX "tracker_matches_tracker_id_first_seen_at_idx" ON "tracker_matches"("tracker_id", "first_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "tracker_matches_tracker_id_listing_id_key" ON "tracker_matches"("tracker_id", "listing_id");

-- AddForeignKey
ALTER TABLE "tracker_matches" ADD CONSTRAINT "tracker_matches_tracker_id_fkey" FOREIGN KEY ("tracker_id") REFERENCES "trackers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracker_matches" ADD CONSTRAINT "tracker_matches_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
