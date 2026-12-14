-- Settings › Webhooks speaks Twenty's contract: targetUrl, operations, description and a
-- per-webhook signing secret. The secret is stored encrypted (AES-GCM, INTEGRATION_ENCRYPTION_KEY).
ALTER TABLE native_webhooks ADD COLUMN description TEXT;
ALTER TABLE native_webhooks ADD COLUMN secret_ciphertext TEXT;
ALTER TABLE native_webhooks ADD COLUMN secret_iv TEXT;
