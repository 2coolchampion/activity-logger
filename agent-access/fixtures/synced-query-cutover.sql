-- Model verified activation after NOTES has suspended legacy publication and agent reads.
UPDATE synced_fixture_journals SET active = 1 WHERE journal = 'synthetic-walk';
