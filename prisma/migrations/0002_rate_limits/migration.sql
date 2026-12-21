CREATE TABLE "RateLimit" (
 "scope" TEXT NOT NULL,
 "ip" INET NOT NULL,
 "expiresAt" TIMESTAMPTZ NOT NULL,
 "hits" INTEGER NOT NULL,
 PRIMARY KEY ("scope", "ip")
);
CREATE INDEX "RateLimit_expiresAt_idx" ON "RateLimit" ("expiresAt");
