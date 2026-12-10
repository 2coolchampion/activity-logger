package io.github.twocoolchampion.activitylogger

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal suspend fun MigrationStageStore.sendPendingBatches(
    client: MigrationStageClient,
    live: Boolean,
) {
    while (true) {
        currentCoroutineContext().ensureActive()
        val batch = nextBatch() ?: return
        if (stopRequested()) return
        val receipt = client.send(batch, live)
        acknowledge(batch, receipt.deletedRevision, receipt.conflictRevision)
    }
}

internal fun MigrationStageStore.sendPendingBatchesBlocking(
    client: MigrationStageClient,
    live: Boolean,
    shouldContinue: () -> Boolean = { true },
) {
    while (shouldContinue()) {
        val batch = nextBatch() ?: return
        if (stopRequested()) return
        val receipt = client.send(batch, live)
        acknowledge(batch, receipt.deletedRevision, receipt.conflictRevision)
    }
}

internal fun MigrationStageStore.recordDeviceRemovalIfRejected(
    failure: MigrationStageRejected
): Boolean = failure.reason == "device_removed" && recordDeviceRemoval()

internal fun VoiceHistory.finishMigration(
    action: MigrationStageStop,
    client: MigrationStageClient = checkNotNull(migrationStage).client(),
) {
    val stage = checkNotNull(migrationStage)
    when (action) {
        MigrationStageStop.CANCEL_PENDING -> {
            client.cancel()
            stage.completeCancellation()
        }
        MigrationStageStop.ROLLBACK_PENDING -> {
            val rollback = client.rollback()
            stage.pendingBatch()?.let { batch ->
                client.reconcile(batch)?.let {
                    stage.acknowledge(batch, it.deletedRevision, it.conflictRevision)
                }
            }
            completeMigrationRollback(rollback)
        }
        else -> error("Expected a cancellation or rollback request.")
    }
}
