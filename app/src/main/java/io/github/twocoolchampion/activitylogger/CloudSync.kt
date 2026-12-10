package io.github.twocoolchampion.activitylogger

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.ListenableWorker.Result
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

internal object CloudSync {
    internal const val WORK_NAME = "activity-logger-cloud-sync"
    private val lock = Any()

    val autoSyncEnabled: Boolean
        get() = BuildConfig.ENABLE_CLOUD_SYNC

    fun enqueueIfNeeded(context: Context, history: VoiceHistory, pullUpdates: Boolean = false) {
        if (!autoSyncEnabled) return
        val status = history.migrationStage?.status() ?: return
        val canPull = pullUpdates && status.stopping == null && status.activation?.cursor != null
        if (status.needsBackgroundWork() || canPull) requestSoon(context)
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
        trigger: CloudSyncTrigger,
        shouldContinue: () -> Boolean = { true },
        clientFactory: (MigrationStageStore) -> MigrationStageClient = { it.client() },
    ): CloudSyncOutcome =
        synchronized(lock) {
            val outbox = history.migrationStage ?: return@synchronized CloudSyncOutcome.Idle
            val client by lazy { clientFactory(outbox) }
            runCloudSync(
                trigger,
                outbox.status(),
                shouldContinue,
                finish = { history.finishMigration(it, client, shouldContinue) },
                activate = { checkpoint ->
                    val cursor =
                        client.reconcileActivation(checkpoint) {
                            outbox.rejectActivation(checkpoint)
                        }
                    outbox.recordActivation(checkpoint, cursor)
                },
                drain = { outbox.sendPendingBatchesBlocking(client, live = true, shouldContinue) },
                pull = {
                    pullCloudPages(
                        shouldContinue,
                        readCursor = {
                            outbox.status()?.takeIf { it.stopping == null }?.activation?.cursor
                        },
                        readPage = { client.changes(it) },
                        applyPage = { cursor, page -> history.applyPulledChanges(cursor, page) },
                    )
                },
                recordRemoval = { outbox.recordDeviceRemoval() },
            )
        }
}

/** WorkManager instantiates this worker by class name after process restart. */
class CloudSyncWorker(context: Context, parameters: WorkerParameters) :
    Worker(context, parameters) {
    override fun doWork(): Result {
        if (!CloudSync.autoSyncEnabled) return Result.success()
        return CloudSync.syncNow(
                VoiceHistory.get(applicationContext),
                CloudSyncTrigger.SCHEDULED,
                shouldContinue = { !isStopped },
            )
            .toWorkResult()
    }
}

internal fun CloudSyncOutcome.toWorkResult(): Result =
    when (this) {
        is CloudSyncOutcome.Retry,
        CloudSyncOutcome.Interrupted -> Result.retry()
        CloudSyncOutcome.Idle,
        CloudSyncOutcome.Completed,
        CloudSyncOutcome.DeviceRemoved -> Result.success()
        is CloudSyncOutcome.Failed -> Result.failure()
    }
