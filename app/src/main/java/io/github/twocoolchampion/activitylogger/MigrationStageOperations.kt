package io.github.twocoolchampion.activitylogger

internal fun MigrationStageStore.sendPendingBatchesBlocking(
    client: MigrationStageClient,
    live: Boolean,
    shouldContinue: () -> Boolean = { true },
) {
    while (shouldContinue()) {
        val batch = nextBatch() ?: return
        if (!shouldContinue() || stopRequested()) return
        val receipt = client.send(batch, live)
        acknowledge(batch, receipt.deletedRevision, receipt.conflictRevision)
    }
}

internal fun MigrationStageStore.recordDeviceRemovalIfRejected(
    failure: MigrationStageRejected
): Boolean = failure.reason == "device_removed" && recordDeviceRemoval()

internal fun VoiceHistory.finishMigration(
    action: MigrationStageStop,
    client: MigrationStageClient,
    shouldContinue: () -> Boolean,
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
                if (!shouldContinue()) return
                client.reconcile(batch)?.let {
                    stage.acknowledge(batch, it.deletedRevision, it.conflictRevision)
                }
            }
            completeMigrationRollback(rollback)
        }
        else -> error("Expected a cancellation or rollback request.")
    }
}
