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

    // Rehearsal probes manually drive retries and lost replies, so automatic
    // background sync runs only in normal production cloud-sync builds.
    val autoSyncEnabled: Boolean
        get() = BuildConfig.ENABLE_CLOUD_SYNC && !BuildConfig.ENABLE_RELEASE_STAGING_REHEARSAL

    fun needsBackgroundWork(status: MigrationStageStatus?): Boolean {
        if (status == null) return false
        val stopping = status.stopping
        if (stopping != null) return stopping.awaitsConfirmation
        val activation = status.activation ?: return false
        return activation.cursor == null || status.pending
    }

    fun enqueueIfNeeded(context: Context, history: VoiceHistory) {
        if (!autoSyncEnabled) return
        val status = history.migrationStage?.status() ?: return
        if (needsBackgroundWork(status)) requestSoon(context)
    }

    fun requestSoon(context: Context) {
        if (!autoSyncEnabled) return
        val work = WorkManager.getInstance(context.applicationContext)
        val existing = runCatching {
            work.getWorkInfosForUniqueWork(WORK_NAME).get(5, TimeUnit.SECONDS)
        }.getOrNull().orEmpty()
        if (existing.any { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount == 0 } ||
            existing.any { it.state == WorkInfo.State.BLOCKED }
        ) {
            return
        }
        val policy = if (existing.any { it.state == WorkInfo.State.RUNNING }) {
            ExistingWorkPolicy.APPEND_OR_REPLACE
        } else {
            ExistingWorkPolicy.REPLACE
        }
        val request = OneTimeWorkRequest.Builder(CloudSyncWorker::class.java)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        work.enqueueUniqueWork(WORK_NAME, policy, request)
    }

    fun syncNow(
        history: VoiceHistory,
        shouldContinue: () -> Boolean = { true },
        clientFactory: (MigrationStageStore) -> MigrationStageClient = { it.client() },
    ): CloudSyncOutcome {
        return synchronized(lock) {
            val outbox = history.migrationStage ?: return CloudSyncOutcome.IDLE
            val status = outbox.status() ?: return CloudSyncOutcome.IDLE
            if (!needsBackgroundWork(status)) return CloudSyncOutcome.IDLE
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
                    val cursor = client.reconcileActivation(checkpoint) { outbox.rejectActivation(checkpoint) }
                    outbox.recordActivation(checkpoint, cursor)
                }
                if (!shouldContinue()) return CloudSyncOutcome.STOPPED
                outbox.sendPendingBatchesBlocking(client, live = true, shouldContinue = shouldContinue)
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
}

/** WorkManager instantiates this worker by class name after process restart. */
class CloudSyncWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        if (!CloudSync.autoSyncEnabled) return Result.success()
        return when (CloudSync.syncNow(VoiceHistory.get(applicationContext), shouldContinue = { !isStopped })) {
            CloudSyncOutcome.IDLE, CloudSyncOutcome.SYNCED -> Result.success()
            CloudSyncOutcome.RETRY, CloudSyncOutcome.STOPPED -> Result.retry()
            CloudSyncOutcome.FAILED -> Result.failure()
        }
    }
}
