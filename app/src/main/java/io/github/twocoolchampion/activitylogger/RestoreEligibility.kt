package io.github.twocoolchampion.activitylogger

internal data class FailedRestoreRecording(
    val id: String,
    val startedAtMillis: Long,
    val hasRetainedData: Boolean,
)

internal data class RestoreEligibility(
    val activeLogs: Int,
    val trashedLogs: Int,
    val pendingRecordings: Int,
    val failedRecordings: List<FailedRestoreRecording>,
    val incompleteCleanup: Boolean,
    val unrecognizedFiles: Boolean,
) {
    val reasons: List<String>
        get() = buildList {
            if (activeLogs > 0)
                add(
                    "This journal has saved local entries ($activeLogs). Restore requires an empty journal."
                )
            if (trashedLogs > 0)
                add("Trash still contains entries ($trashedLogs). Open Trash to review them.")
            if (pendingRecordings > 0)
                add("A recording is in progress or awaiting recovery. Finish it before restoring.")
            if (failedRecordings.isNotEmpty())
                add("Review the failed recordings below before restoring.")
            if (incompleteCleanup)
                add(
                    "Some deleted recording files still need cleanup. Restart Activity Logger and check again."
                )
            if (unrecognizedFiles)
                add(
                    "The recordings folder contains files without matching journal entries. Restore is blocked to preserve those files."
                )
        }

    fun requireEmpty() {
        if (reasons.isNotEmpty()) throw RestoreBlockedException(this)
    }
}

internal class RestoreBlockedException(val eligibility: RestoreEligibility) :
    IllegalStateException(
        "Restore requires an empty journal. ${eligibility.reasons.joinToString(" ")}"
    )
