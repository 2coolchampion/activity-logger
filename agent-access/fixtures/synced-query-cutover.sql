-- Model verified activation on the disposable fixture. An owner can still inspect or remove stored copies.
UPDATE synced_fixture_journals SET active = 1, legacy_suspended = 1 WHERE journal = 'synthetic-walk';
