DROP TRIGGER IF EXISTS replacement_batch_keep_insert;
DROP TRIGGER IF EXISTS replacement_batch_keep_update;
DROP TRIGGER IF EXISTS replacement_batch_keep_delete;
DROP INDEX IF EXISTS replacement_request_expiry;

DROP TABLE IF EXISTS replacement_installations;
DROP TABLE IF EXISTS replacement_requests;
