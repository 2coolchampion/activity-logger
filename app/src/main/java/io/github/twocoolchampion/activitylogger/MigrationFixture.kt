package io.github.twocoolchampion.activitylogger

/** Known sample values used by the seeded SQLite journal and independent synthetic Drive objects. */
internal object MigrationFixture {
    const val CREATED = 1_764_000_000_000L
    const val ZONE = "Pacific/Auckland"
    const val FORMATTED_ID = "fixture-unicode"
    const val CLEARED_ID = "fixture-cleared"
    const val TRASHED_ID = "fixture-trash"
    const val VOICE_ID = "fixture-tone"
    const val DRAFT_ID = "fixture-draft"
    const val LEGACY_ID = "fixture-legacy"
    const val STAGING_DELETE_ID = "fixture-staging-delete"
    const val OLDER_LOCAL_TEXT = "Older SQLite copy before joining"
    const val PRE_SYNC_ID = "fixture-purged-before-sync"
    const val PRE_SYNC_TEXT = "Text purged on this phone before sync"
    const val LONG_RECOVERY_ID = "fixture-long-recovery"
    const val STAGING_DELETE_TEXT = "Discard this synthetic note during staging"
    const val FIRST_TEXT = "🌱 e\u0301\n"
    const val FORMATTED_TEXT = "🌱 e\u0301\n雪"
    const val STYLES = "[[\"b\",0,2],[\"i\",3,5]]"
    const val LEGACY_TEXT = "Café 🌱\n一"
    const val TRASHED_TEXT = "A synthetic note in Trash"
    const val FIRST_EDIT = CREATED + 250L
    const val SECOND_EDIT = CREATED + 500L
    const val LEGACY_SAVE = CREATED + 17_500L
    const val EDIT_GAP = 3_000L
    const val TONE_ASSET = "migration-fixture/restore-tone.m4a"

    val formatted = MigrationNote(
        TextLog(FORMATTED_ID, CREATED, ZONE, null, FORMATTED_TEXT, SECOND_EDIT, false, STYLES),
        listOf(
            NoteChange(1, 1, FIRST_EDIT, "insert", 0, "", FIRST_TEXT, EDIT_GAP),
            NoteChange(2, 1, SECOND_EDIT, "insert", 6, "", "雪", EDIT_GAP),
        ),
    )
    val cleared = MigrationNote(
        TextLog(CLEARED_ID, CREATED, ZONE, null, "", SECOND_EDIT, false),
        listOf(
            NoteChange(1, 1, FIRST_EDIT, "insert", 0, "", "Clear me", EDIT_GAP),
            NoteChange(2, 2, SECOND_EDIT, "delete", 0, "Clear me", "", EDIT_GAP),
        ),
    )
    val legacy = MigrationNote(
        TextLog(LEGACY_ID, CREATED, "Asia/Kathmandu", null, LEGACY_TEXT, LEGACY_SAVE, false, legacyUpdatedAt = true),
        listOf(NoteChange.baseline(LEGACY_TEXT, LEGACY_SAVE)),
    )

    fun seed(history: VoiceHistory, audio: ByteArray?, now: Long) {
        val unicode = NoteEditor(FORMATTED_ID, FIRST_TEXT, CREATED, ZONE, draft = false)
        check(history.saveNote(unicode, done = true, atMillis = FIRST_EDIT, burstGapMillis = EDIT_GAP))
        check(history.saveNote(unicode.copy(text = FORMATTED_TEXT, formatJson = STYLES), done = true,
            atMillis = SECOND_EDIT, burstGapMillis = EDIT_GAP))
        val cleared = unicode.copy(id = CLEARED_ID, text = "Clear me")
        check(history.saveNote(cleared, done = true, atMillis = FIRST_EDIT, burstGapMillis = EDIT_GAP))
        check(history.saveNote(cleared.copy(text = ""), done = true, atMillis = SECOND_EDIT, burstGapMillis = EDIT_GAP))
        check(history.saveNote(unicode.copy(id = TRASHED_ID, text = TRASHED_TEXT), done = true, atMillis = FIRST_EDIT))
        history.moveToTrash(TRASHED_ID, now)
        check(history.saveNote(unicode.copy(id = DRAFT_ID, text = "Unfinished synthetic draft", draft = true),
            done = false, atMillis = FIRST_EDIT))
        if (audio != null) {
            history.begin(VOICE_ID).writeBytes(audio)
            history.markStarted(VOICE_ID, CREATED + 100_000L)
            check(history.finish(VOICE_ID, interrupted = false))
        }
    }
}
