INSERT INTO shared_notes (id, created_at_ms, capture_zone, edited_at_ms, legacy_saved_at_ms, body) VALUES
    ('sample-legacy', unixepoch('2026-11-27T23:59:59Z') * 1000, 'Etc/UTC', NULL,
        unixepoch('2026-11-28T08:00:00Z') * 1000, 'Sample feedback from a note with a legacy save time.'),
    ('sample-start', unixepoch('2026-11-28T00:00:00Z') * 1000, 'Europe/Zagreb',
        unixepoch('2026-11-28T00:01:00Z') * 1000, NULL, 'Sample feedback: Keep the note editor focused when it opens.'),
    ('sample-a', unixepoch('2026-11-28T16:30:00Z') * 1000, 'Europe/Zagreb',
        unixepoch('2026-11-28T17:00:00Z') * 1000, NULL, 'Sample feedback: Show the last content edit time.'),
    ('sample-b', unixepoch('2026-11-28T16:30:00Z') * 1000, 'Europe/Zagreb',
        unixepoch('2026-11-28T17:01:00Z') * 1000, NULL, 'Sample feedback: Let me select several notes to share in one step. 🙂'),
    ('sample-end', unixepoch('2026-11-29T00:00:00Z') * 1000, 'Etc/UTC',
        unixepoch('2026-11-29T00:01:00Z') * 1000, NULL, 'Sample feedback outside the November 28 UTC range.'),
    ('sample-long', unixepoch('2026-11-29T00:02:00Z') * 1000, 'Etc/UTC', NULL, NULL,
        replace(hex(zeroblob(2000)), '00', '🙂🙂') || 'End of a long sample note.');
