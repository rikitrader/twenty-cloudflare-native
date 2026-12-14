-- Settings › API keys sets an expiry when a key is created and when its token is generated.
ALTER TABLE native_api_keys ADD COLUMN expires_at TEXT;
