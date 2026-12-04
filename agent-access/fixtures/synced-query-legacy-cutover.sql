-- Close legacy publication and agent reads before activating the separate SYNC fixture.
UPDATE synced_fixture_legacy_state SET suspended = 1 WHERE id = 1;
