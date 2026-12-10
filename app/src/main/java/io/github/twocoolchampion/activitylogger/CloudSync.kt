package io.github.twocoolchampion.activitylogger

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.IOException
import java.util.concurrent.TimeUnit

internal enum class CloudSyncOutcome {
    IDLE,
    SYNCED,
    RETRY,
    STOPPED,
    FAILED,
}

internal object CloudSync {
    internal const val WORK_NAME = "activity-logger-cloud-sync"
    internal val lock = Any()

    val autoSyncEnabled: Boolean
        get() = BuildConfig.ENABLE_CLOUD_SYNC

    fun needsBackgroundWork(status: MigrationStageStatus?): Boolean {
        if (status == null) return false
        val stopping = status.stopping
        if (stopping != null) return stopping.awaitsConfirmation
        val activation = status.activation ?: return false
        return activation.cursor == null || status.pending
    }

    fun enqueueIfNeeded(context: Context, history: VoiceHistory, pullUpdates: Boolean = false) {
        if (!autoSyncEnabled) return
        val status = history.migrationStage?.status() ?: return
        val canPull = pullUpdates && status.stopping == null && status.activation?.cursor != null
        if (needsBackgroundWork(status) || canPull) requestSoon(context)
    }

    fun requestSoon(context: Context) {
        if (!autoSyncEnabled) return
        val work = WorkManager.getInstance(context.applicationContext)
        val existing =
            runCatching { work.getWorkInfosForUniqueWork(WORK_NAME).get(5, TimeUnit.SECONDS) }
                .getOrNull()
                .orEmpty()
        if (
            existing.any { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount == 0 } ||
                existing.any { it.state == WorkInfo.State.BLOCKED }
        ) {
            return
        }
        val policy =
            if (existing.any { it.state == WorkInfo.State.RUNNING }) {
                ExistingWorkPolicy.APPEND_OR_REPLACE
            } else {
                ExistingWorkPolicy.REPLACE
            }
        val request =
            OneTimeWorkRequest.Builder(CloudSyncWorker::class.java)
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                )
                .build()
        work.enqueueUniqueWork(WORK_NAME, policy, request)
    }

    fun syncNow(
        history: VoiceHistory,
        pullUpdates: Boolean = false,
        shouldContinue: () -> Boolean = { true },
        clientFactory: (MigrationStageStore) -> MigrationStageClient = { it.client() },
    ): CloudSyncOutcome {
        return synchronized(lock) {
            val outbox = history.migrationStage ?: return CloudSyncOutcome.IDLE
            val status = outbox.status() ?: return CloudSyncOutcome.IDLE
            val canPull =
                pullUpdates && status.stopping == null && status.activation?.cursor != null
            if (!needsBackgroundWork(status) && !canPull) return CloudSyncOutcome.IDLE
            if (!shouldContinue()) return CloudSyncOutcome.STOPPED
            try {
                val stopping = status.stopping
                if (stopping?.awaitsConfirmation == true) {
                    history.finishMigration(stopping, clientFactory(outbox))
                    return CloudSyncOutcome.SYNCED
                }
                val activation = status.activation ?: return CloudSyncOutcome.IDLE
                val client = clientFactory(outbox)
                if (activation.cursor == null) {
                    val checkpoint = activation.checkpoint
                    val cursor =
                        client.reconcileActivation(checkpoint) {
                            outbox.rejectActivation(checkpoint)
                        }
                    outbox.recordActivation(checkpoint, cursor)
                }
                if (!shouldContinue()) return CloudSyncOutcome.STOPPED
                outbox.sendPendingBatchesBlocking(
                    client,
                    live = true,
                    shouldContinue = shouldContinue,
                )
                if (!shouldContinue()) return CloudSyncOutcome.STOPPED
                pullChangesBlocking(history, outbox, client, shouldContinue)
                if (!shouldContinue()) CloudSyncOutcome.STOPPED else CloudSyncOutcome.SYNCED
            } catch (rejected: MigrationStageRejected) {
                outbox.recordDeviceRemovalIfRejected(rejected)
                CloudSyncOutcome.FAILED
            } catch (_: IOException) {
                CloudSyncOutcome.RETRY
            } catch (_: Exception) {
                CloudSyncOutcome.FAILED
            }
        }
    }

    private fun pullChangesBlocking(
        history: VoiceHistory,
        outbox: MigrationStageStore,
        client: MigrationStageClient,
        shouldContinue: () -> Boolean,
    ) {
        while (shouldContinue()) {
            val status = outbox.status() ?: return
            if (status.stopping != null) return
            val cursor = status.activation?.cursor ?: return
            val page = client.changes(cursor)
            history.applyPulledChanges(cursor, page)
            if (!page.more) return
            // Guard against a malformed server response looping forever on the same cursor.
            if (page.cursor == null || page.cursor == cursor) return
        }
    }
}

/** WorkManager instantiates this worker by class name after process restart. */
class CloudSyncWorker(context: Context, parameters: WorkerParameters) :
    Worker(context, parameters) {
    override fun doWork(): Result {
        if (!CloudSync.autoSyncEnabled) return Result.success()
        return when (
            CloudSync.syncNow(
                VoiceHistory.get(applicationContext),
                pullUpdates = true,
                shouldContinue = { !isStopped },
            )
        ) {
            CloudSyncOutcome.IDLE,
            CloudSyncOutcome.SYNCED -> Result.success()
            CloudSyncOutcome.RETRY,
            CloudSyncOutcome.STOPPED -> Result.retry()
            CloudSyncOutcome.FAILED -> Result.failure()
        }
    }
}
