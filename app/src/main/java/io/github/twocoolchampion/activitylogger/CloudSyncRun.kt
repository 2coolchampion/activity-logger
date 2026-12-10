package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.util.concurrent.CancellationException

internal enum class CloudSyncTrigger {
    MANUAL,
    SCHEDULED,
    SETUP,
}

internal enum class CloudSyncStep {
    FINISH,
    ACTIVATE,
    TRANSFER,
}

internal sealed interface CloudSyncOutcome {
    data object Idle : CloudSyncOutcome

    data object Completed : CloudSyncOutcome

    data object Interrupted : CloudSyncOutcome

    data object DeviceRemoved : CloudSyncOutcome

    data class Retry(val step: CloudSyncStep) : CloudSyncOutcome

    data class Failed(val cause: Exception) : CloudSyncOutcome
}

internal fun MigrationStageStatus.needsBackgroundWork(): Boolean =
    stopping?.awaitsConfirmation ?: (activation != null && (activation.cursor == null || pending))

internal fun runCloudSync(
    trigger: CloudSyncTrigger,
    status: MigrationStageStatus?,
    shouldContinue: () -> Boolean,
    finish: (MigrationStageStop) -> Unit,
    activate: (MigrationStageCheckpoint) -> Unit,
    drain: () -> Unit,
    pull: () -> Unit,
    recordRemoval: () -> Boolean,
): CloudSyncOutcome {
    val stopping = status?.stopping
    val activation = status?.activation
    var step =
        when {
            stopping?.awaitsConfirmation == true -> CloudSyncStep.FINISH
            stopping != null || activation == null -> return CloudSyncOutcome.Idle
            activation.cursor == null -> CloudSyncStep.ACTIVATE
            trigger == CloudSyncTrigger.SETUP -> return CloudSyncOutcome.Idle
            else -> CloudSyncStep.TRANSFER
        }
    if (!shouldContinue()) return CloudSyncOutcome.Interrupted
    return runCatching {
            when (step) {
                CloudSyncStep.FINISH -> finish(checkNotNull(stopping))
                CloudSyncStep.ACTIVATE -> activate(checkNotNull(activation).checkpoint)
                CloudSyncStep.TRANSFER -> Unit
            }
            if (
                step != CloudSyncStep.FINISH &&
                    trigger != CloudSyncTrigger.SETUP &&
                    shouldContinue()
            ) {
                step = CloudSyncStep.TRANSFER
                drain()
                if (shouldContinue()) pull()
            }
            if (shouldContinue()) CloudSyncOutcome.Completed else CloudSyncOutcome.Interrupted
        }
        .getOrElse { failure ->
            when (failure) {
                is CancellationException -> throw failure
                is MigrationStageRejected ->
                    if (failure.reason == "device_removed" && recordRemoval())
                        CloudSyncOutcome.DeviceRemoved
                    else CloudSyncOutcome.Failed(failure)
                is IOException ->
                    if (shouldContinue()) CloudSyncOutcome.Retry(step)
                    else CloudSyncOutcome.Interrupted
                is Exception -> CloudSyncOutcome.Failed(failure)
                else -> throw failure
            }
        }
}

internal fun pullCloudPages(
    shouldContinue: () -> Boolean,
    readCursor: () -> String?,
    readPage: (String) -> SyncedChangesPage,
    applyPage: (String, SyncedChangesPage) -> Unit,
) {
    while (shouldContinue()) {
        val cursor = readCursor() ?: return
        if (!shouldContinue()) return
        val page = readPage(cursor)
        applyPage(cursor, page)
        if (!page.more || page.cursor == null || page.cursor == cursor) return
    }
}
