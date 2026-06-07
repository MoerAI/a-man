ALTER INDEX IF EXISTS "accounts_tenant_provider_idx" RENAME TO "accounts_tenant_provider_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "usage_snapshots_account_metric_idx" RENAME TO "usage_snapshots_account_metric_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "ingestion_nonces_device_delivery_idx" RENAME TO "ingestion_nonces_device_delivery_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_tenant_provider_idx" ON "accounts" USING btree ("tenant_id", "provider");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "devices_tenant_idx" ON "devices" USING btree ("tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "encrypted_credentials_account_idx" ON "encrypted_credentials" USING btree ("account_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consent_ledger_tenant_created_idx" ON "consent_ledger" USING btree ("tenant_id", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ingestion_nonces_device_delivery_idx" ON "ingestion_nonces" USING btree ("device_id", "delivery_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ingestion_nonces_expires_at_idx" ON "ingestion_nonces" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "usage_snapshots_account_metric_idx" ON "usage_snapshots" USING btree ("account_id", "metric_type", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "usage_snapshots_latest_unique_idx" ON "usage_snapshots" USING btree ("tenant_id", "account_id", "provider", "metric_type", "tier", "unit", "source");
