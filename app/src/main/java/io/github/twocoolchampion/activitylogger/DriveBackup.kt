package io.github.twocoolchampion.activitylogger

import android.accounts.Account
import android.content.Context
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.json.JSONObject

internal object DriveBackup {
    private const val SCOPE = "https://www.googleapis.com/auth/drive.file"
    private const val PERIODIC = "activity-logger-backup-periodic"
    private const val IMMEDIATE = "activity-logger-backup-soon"
    private const val MANUAL = "activity-logger-backup-now"
    private const val MANUAL_METERED = "activity-logger-backup-now-metered"
    internal const val VERIFY = "verify"
    internal const val METERED = "metered-allowed"
    internal const val DESTINATION_REVISION = "destination-revision"

    internal val lock = Any()
    private val unmetered =
        Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED).build()

    fun authorizationRequest(email: String? = null): AuthorizationRequest =
        AuthorizationRequest.builder()
            .setRequestedScopes(listOf(Scope(SCOPE)))
            .setOptOutIncludingGrantedScopes(true)
            .apply { email?.let { setAccount(Account(it, "com.google")) } }
            .build()

    fun connect(context: Context, result: AuthorizationResult) {
        val transport = transport(context, result)
        val account = transport.account()
        val state = DriveBackupState(context)
        synchronized(lock) { state.connect(account) }
        WorkManager.getInstance(context)
            .enqueueUniquePeriodicWork(
                PERIODIC,
                ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequest.Builder(DriveBackupWorker::class.java, 15, TimeUnit.MINUTES)
                    .setConstraints(unmetered)
                    .build(),
            )
        requestSoon(context)
    }

    fun requestSoon(context: Context, forceVerify: Boolean = false, allowMetered: Boolean = false) {
        require(!allowMetered || forceVerify)
        val state = DriveBackupState(context)
        if (state.accountId == null) return
        val destinationRevision = state.destinationRevision
        val input = Data.Builder().putBoolean(VERIFY, forceVerify)
        if (allowMetered) {
            input.putBoolean(METERED, true).putString(DESTINATION_REVISION, destinationRevision)
        }
        val name =
            when {
                allowMetered -> "$MANUAL_METERED-$destinationRevision"
                forceVerify -> MANUAL
                else -> IMMEDIATE
            }
        val network =
            if (allowMetered)
                Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
            else unmetered
        val work = WorkManager.getInstance(context)
        var policy = ExistingWorkPolicy.KEEP
        if (forceVerify) {
            val scheduled = work.getWorkInfosForUniqueWork(name).get(5, TimeUnit.SECONDS)
            if (scheduled.any { it.state == WorkInfo.State.RUNNING }) return
            if (scheduled.any { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount > 0 }) {
                // A manual tap can retry a backed-off request after the connection recovers.
                policy = ExistingWorkPolicy.REPLACE
            }
            val connection = BackupConnection.current(context)
            val message =
                when {
                    connection.canUpload(allowMetered) -> "Backup queued."
                    !connection.validated -> "Waiting for an internet connection."
                    else -> "Waiting for an unmetered connection."
                }
            state.updateStatus(message)
            BackupDiagnostics(context)
                .record(BackupEvent.QUEUED, "manual allowMetered=$allowMetered $connection")
        }
        work
            .enqueueUniqueWork(
                name,
                policy,
                OneTimeWorkRequest.Builder(DriveBackupWorker::class.java)
                    .setConstraints(network)
                    .setInputData(input.build())
                    .apply { if (allowMetered) addTag(MANUAL_METERED) }
                    .build(),
            )
            .result
            .get(5, TimeUnit.SECONDS)
    }

    fun disconnect(context: Context) {
        DriveBackupState(context).disconnect()
        WorkManager.getInstance(context).apply {
            cancelUniqueWork(PERIODIC)
            cancelUniqueWork(IMMEDIATE)
            cancelUniqueWork(MANUAL)
            cancelAllWorkByTag(MANUAL_METERED)
        }
    }

    /** Only scheduler states and attempt counts belong in the shareable diagnostic report. */
    fun workSummary(context: Context): String {
        val work = WorkManager.getInstance(context)
        return listOf(
                MANUAL to "Manual",
                MANUAL_METERED to "Manual on metered",
                IMMEDIATE to "Automatic queued",
                PERIODIC to "Automatic periodic",
            )
            .joinToString("\n") { (name, title) ->
                val request =
                    if (name == MANUAL_METERED) work.getWorkInfosByTag(name)
                    else work.getWorkInfosForUniqueWork(name)
                val infos = runCatching { request.get(2, TimeUnit.SECONDS) }.getOrNull()
                val states =
                    infos?.let { all ->
                        val active = all.filterNot { it.state.isFinished }
                        (active.ifEmpty { all.takeLast(4) })
                            .joinToString { "${it.state} (attempts ${it.runAttemptCount})" }
                            .ifEmpty { "none" }
                    } ?: "unavailable"
                "$title: $states"
            }
    }

    fun errorMessage(error: Exception): String =
        when (error) {
            is BackupNetworkChanged -> "Waiting for an eligible internet connection."
            is DriveReconnectException -> "Reconnect Google Drive to continue."
            is DriveResponseException ->
                when {
                    error.rateLimited || error.status == 429 -> "Drive is busy. Try again shortly."
                    error.status == 401 -> "Reconnect Google Drive to continue."
                    error.status == 403 ->
                        "Google Drive denied access. Check this app's Drive API setup and account consent."
                    error.status == 404 ->
                        "A required Drive file is missing. Try backing up again or choose another generation."
                    error.status >= 500 ->
                        "Google Drive is temporarily unavailable. Try again later."
                    else -> "Google Drive could not finish this request (HTTP ${error.status})."
                }
            is IOException,
            is TimeoutException ->
                "A network or file error interrupted the operation. Saved logs are still on this device."
            is IllegalArgumentException,
            is IllegalStateException -> error.message ?: "The backup could not be verified."
            else -> "Google Drive could not complete this operation."
        }

    fun engine(
        context: Context,
        state: DriveBackupState,
        active: () -> Boolean = { true },
    ): BackupEngine =
        BackupEngine(
            linkedDrive(context, state, active),
            File(context.cacheDir, "drive-backup"),
            VoiceHistory.get(context)::audioFile,
        )

    fun linkedDrive(
        context: Context,
        state: DriveBackupState,
        active: () -> Boolean = { true },
    ): DriveTransport {
        val destination = state.folderId
        val accountId = state.accountId ?: throw DriveReconnectException()
        val result =
            try {
                Tasks.await(
                    Identity.getAuthorizationClient(context)
                        .authorize(authorizationRequest(state.email)),
                    30,
                    TimeUnit.SECONDS,
                )
            } catch (error: ExecutionException) {
                throw DriveReconnectException(error.cause)
            }
        val transport =
            transport(context, result, destination) {
                active() && state.accountId == accountId && state.folderId == destination
            }
        if (transport.account().id != accountId || state.accountId != accountId)
            throw DriveReconnectException()
        return transport
    }

    private fun transport(
        context: Context,
        result: AuthorizationResult,
        destination: String? = null,
        active: () -> Boolean = { true },
    ): DriveTransport {
        if (
            result.hasResolution() ||
                SCOPE !in result.grantedScopes ||
                result.accessToken.isNullOrEmpty()
        )
            throw DriveReconnectException()
        return DriveTransport(context, checkNotNull(result.accessToken), active, destination)
    }
}

internal class DriveReconnectException(cause: Throwable? = null) : Exception(cause)

internal class BackupNetworkChanged : IOException()

internal data class DriveBackupStatus(
    val accountName: String?,
    val accountEmail: String?,
    val lastBackupMillis: Long,
    val status: String,
    val pendingCount: Int?,
    val folderName: String?,
)

internal class DriveBackupState(context: Context) {
    private val prefs = context.getSharedPreferences("drive-backup", Context.MODE_PRIVATE)

    val accountId: String?
        get() = prefs.getString("accountId", null)

    val folderId: String?
        get() = prefs.getString("folderId", null)

    val email: String?
        get() = prefs.getString("email", null)

    val destinationRevision: String
        get() = prefs.getString("destinationRevision", "existing").orEmpty()

    val status: String
        get() = prefs.getString("status", "").orEmpty()

    val lastBackupMillis: Long
        get() = prefs.getLong("lastMillis", 0)

    fun connect(account: DriveAccount) {
        val editor = prefs.edit()
        if (accountId != account.id)
            editor.clear().putString("destinationRevision", UUID.randomUUID().toString())
        editor
            .putString("accountName", account.name)
            .putString("accountId", account.id)
            .putString("email", account.email)
            .putString("status", "Connected to Google Drive.")
            .apply()
    }

    fun disconnect() {
        prefs.edit().clear().apply()
    }

    fun setDestination(folder: RemoteBackupFile?) {
        if (folderId == folder?.id) return
        check(
            prefs
                .edit()
                .putString("destinationRevision", UUID.randomUUID().toString())
                .putString("folderId", folder?.id)
                .putString("folderName", folder?.name)
                .remove("lastMillis")
                .remove("lastGeneration")
                .remove("fingerprints")
                .putString("status", "Backup location changed. A backup is queued.")
                .commit()
        ) {
            "Could not save the backup location."
        }
    }

    fun updateStatus(text: String) {
        prefs.edit().putString("status", text).apply()
    }

    private var cachedVersion: Long? = null
    private var cachedFingerprints: Map<String, String>? = null

    @Synchronized
    fun journalStatus(repository: VoiceHistory): DriveBackupStatus {
        val version = repository.feedVersion.value
        if (version != cachedVersion) {
            try {
                cachedFingerprints = repository.backupFingerprints(::fingerprint)
                cachedVersion = version
            } catch (_: Exception) {
                return snapshot(null)
            }
        }
        return snapshot(cachedFingerprints)
    }

    fun snapshot(current: Map<String, String>?): DriveBackupStatus =
        DriveBackupStatus(
            prefs.getString("accountName", null),
            email,
            lastBackupMillis,
            status,
            current?.let(::countChanged),
            prefs.getString("folderName", null),
        )

    fun countChanged(current: Map<String, String>): Int {
        val previous =
            runCatching { JSONObject(prefs.getString("fingerprints", "{}").orEmpty()) }
                .getOrElse { JSONObject() }
        val updated = current.count { (id, fingerprint) -> previous.optString(id) != fingerprint }
        return updated + previous.keys().asSequence().count { it !in current }
    }

    fun complete(commit: BackupCommit, fingerprints: Map<String, String>) {
        prefs
            .edit()
            .putLong("lastMillis", commit.timeMillis)
            .putString("lastGeneration", commit.generationId)
            .putString("fingerprints", JSONObject(fingerprints).toString())
            .putString("status", "Backup verified.")
            .apply()
    }

    companion object {
        fun fingerprints(logs: List<BackupLog>): Map<String, String> =
            logs.associate { log -> log.id to fingerprint(log, log.changes.asSequence()) }

        private fun fingerprint(log: BackupLog, changes: Sequence<NoteChange>): String {
            val metadata =
                JSONObject()
                    .put("started", log.startedAtMillis)
                    .put("updated", log.updatedAtMillis)
                    .put("zone", log.zoneId)
                    .put("interrupted", log.interrupted)
                    .put("duration", log.durationMillis ?: JSONObject.NULL)
                    .put("text", log.text ?: JSONObject.NULL)
            if (log.text == null) return sha256(metadata.toString().byteInputStream())

            metadata.put("draft", log.draft).put("format", log.formatJson)
            val digest = MessageDigest.getInstance("SHA-256")
            digest.update(metadata.toString().toByteArray())
            for (change in changes) {
                digest.update(10.toByte())
                digest.update(change.backupJson().toString().toByteArray())
            }
            return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
        }
    }
}

/** WorkManager instantiates this worker by class name after process restart. */
class DriveBackupWorker(context: Context, parameters: WorkerParameters) :
    Worker(context, parameters) {
    override fun doWork(): Result =
        synchronized(DriveBackup.lock) {
            val state = DriveBackupState(applicationContext)
            val linked = state.accountId ?: return Result.success()
            val allowMetered = inputData.getBoolean(DriveBackup.METERED, false)
            val destinationRevision = state.destinationRevision
            if (
                allowMetered &&
                    inputData.getString(DriveBackup.DESTINATION_REVISION) != destinationRevision
            ) {
                return Result.success()
            }
            val connection = BackupConnection.current(applicationContext)
            val diagnostics = BackupDiagnostics(applicationContext)
            val source =
                if (inputData.getBoolean(DriveBackup.VERIFY, false)) "manual" else "automatic"
            val attempt = "$source attempt=${runAttemptCount + 1} allowMetered=$allowMetered"
            if (!connection.canUpload(allowMetered)) {
                diagnostics.record(BackupEvent.WAITING, "$attempt $connection")
                return Result.retry()
            }
            diagnostics.record(BackupEvent.STARTED, "$attempt $connection")
            var stage = "read-journal"
            try {
                val logs = VoiceHistory.get(applicationContext).backupEntries()
                if (logs.isEmpty() && state.lastBackupMillis == 0L) {
                    state.updateStatus(
                        "No local logs to back up. Restore a previous backup or add a log."
                    )
                    diagnostics.record(BackupEvent.NO_CHANGES, attempt)
                    return Result.success()
                }
                val fingerprints = DriveBackupState.fingerprints(logs)
                if (
                    !inputData.getBoolean(DriveBackup.VERIFY, false) &&
                        state.lastBackupMillis > 0L &&
                        state.countChanged(fingerprints) == 0
                ) {
                    state.updateStatus("No local changes to back up.")
                    diagnostics.record(BackupEvent.NO_CHANGES, attempt)
                    return Result.success()
                }
                state.updateStatus("Backing up to Google Drive…")
                stage = "connect-to-drive"
                val engine =
                    DriveBackup.engine(applicationContext, state) {
                        if (
                            !isStopped &&
                                !BackupConnection.current(applicationContext)
                                    .canUpload(allowMetered)
                        ) {
                            throw BackupNetworkChanged()
                        }
                        !isStopped
                    }
                stage = "verify-and-upload"
                val archive = engine.backUp(logs)
                if (state.accountId == linked && !isStopped) {
                    state.complete(archive, fingerprints)
                    diagnostics.record(BackupEvent.VERIFIED, attempt)
                }
                Result.success()
            } catch (error: Exception) {
                if (isStopped) {
                    if (
                        state.accountId == linked &&
                            state.destinationRevision == destinationRevision
                    ) {
                        state.updateStatus("Backup paused. Waiting to retry.")
                    }
                    diagnostics.record(BackupEvent.PAUSED, "$attempt stage=$stage")
                    return Result.retry()
                }
                if (state.accountId == linked) state.updateStatus(DriveBackup.errorMessage(error))
                diagnostics.record(
                    BackupEvent.FAILED,
                    "$attempt stage=$stage error=${backupErrorCode(error)}",
                )
                when (error) {
                    is DriveResponseException ->
                        if (error.rateLimited || error.status == 429 || error.status >= 500) {
                            Result.retry()
                        } else {
                            Result.failure()
                        }
                    is IOException,
                    is TimeoutException -> Result.retry()
                    else -> Result.failure()
                }
            }
        }
}
