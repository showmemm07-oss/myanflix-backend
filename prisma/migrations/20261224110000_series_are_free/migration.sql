ALTER TABLE "series" ALTER COLUMN "accessType" SET DEFAULT 'FREE';

UPDATE "series"
SET "accessType" = 'FREE'
WHERE "accessType" <> 'FREE';

UPDATE "movies"
SET "accessType" = 'FREE'
WHERE "seriesId" IS NOT NULL AND "accessType" <> 'FREE';
