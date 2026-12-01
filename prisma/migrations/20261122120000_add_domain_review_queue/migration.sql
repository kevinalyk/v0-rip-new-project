ALTER TABLE "NewDomainRegistration" ADD COLUMN IF NOT EXISTS "reviewStatus" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "NewDomainRegistration" ADD COLUMN IF NOT EXISTS "reviewReason" TEXT;
ALTER TABLE "NewDomainRegistration" ADD COLUMN IF NOT EXISTS "reviewedAt" TIMESTAMP(3);
ALTER TABLE "NewDomainRegistration" ADD COLUMN IF NOT EXISTS "reviewedBy" TEXT;

CREATE INDEX IF NOT EXISTS "NewDomainRegistration_reviewStatus_registeredOn_idx" ON "NewDomainRegistration"("reviewStatus", "registeredOn");
