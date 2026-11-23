package io.github.twocoolchampion.activitylogger

import android.accounts.Account
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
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
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.json.JSONObject

internal object DriveBackup {
    private const val SCOPE = "https://www.googleapis.com/auth/drive.file"
    private const val PERIODIC = "activity-logger-backup-periodic"
    private const val IMMEDIATE = "activity-logger-backup-soon"
    private const val MANUAL = "activity-logger-backup-now"
    internal const val VERIFY = "verify"

    internal val lock = Any()
    private val unmetered = Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED).build()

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
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequest.Builder(DriveBackupWorker::class.java, 15, TimeUnit.MINUTES).setConstraints(unmetered).build(),
        )
        requestSoon(context)
    }

    fun requestSoon(context: Context, forceVerify: Boolean = false) {
        if (DriveBackupState(context).accountId == null) return
        WorkManager.getInstance(context).enqueueUniqueWork(
            if (forceVerify) MANUAL else IMMEDIATE,
            ExistingWorkPolicy.KEEP,
            OneTimeWorkRequest.Builder(DriveBackupWorker::class.java)
                .setConstraints(unmetered)
                .setInputData(Data.Builder().putBoolean(VERIFY, forceVerify).build())
                .build(),
        )
    }

    fun disconnect(context: Context) {
        DriveBackupState(context).disconnect()
        WorkManager.getInstance(context).apply {
            cancelUniqueWork(PERIODIC)
            cancelUniqueWork(IMMEDIATE)
            cancelUniqueWork(MANUAL)
        }
    }

    fun isUnmetered(context: Context): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val connection = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
        return connection.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            connection.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }

    fun errorMessage(error: Exception): String = when (error) {
        is DriveReconnectException -> "Reconnect Google Drive to continue."
        is DriveResponseException -> when {
            error.rateLimited || error.status == 429 -> "Drive is busy. Try again shortly."
            error.status == 401 -> "Reconnect Google Drive to continue."
            error.status == 403 -> "Google Drive denied access. Check this app's Drive API setup and account consent."
            error.status == 404 -> "A required Drive file is missing. Try backing up again or choose another generation."
            error.status >= 500 -> "Google Drive is temporarily unavailable. Try again later."
            else -> "Google Drive could not finish this request (HTTP ${error.status})."
        }
        is IOException, is TimeoutException -> "A network or file error interrupted the operation. Saved logs are still on this device."
        is IllegalArgumentException, is IllegalStateException -> error.message ?: "The backup could not be verified."
        else -> "Google Drive could not complete this operation."
    }

    fun engine(context: Context, state: DriveBackupState, active: () -> Boolean = { true }): BackupEngine =
        BackupEngine(linkedDrive(context, state, active), File(context.cacheDir, "drive-backup"), VoiceHistory.get(context)::audioFile)

    fun linkedDrive(context: Context, state: DriveBackupState, active: () -> Boolean = { true }): DriveTransport {
        val destination = state.folderId
        val accountId = state.accountId ?: throw DriveReconnectException()
        val result = try {
            Tasks.await(
                Identity.getAuthorizationClient(context).authorize(authorizationRequest(state.email)),
                30, TimeUnit.SECONDS,
            )
        } catch (_: ExecutionException) {
            throw DriveReconnectException()
        }
        val transport = transport(context, result, destination) {
            active() && state.accountId == accountId && state.folderId == destination
        }
        if (transport.account().id != accountId || state.accountId != accountId) throw DriveReconnectException()
        return transport
    }

    private fun transport(
        context: Context, result: AuthorizationResult, destination: String? = null, active: () -> Boolean = { true },
    ): DriveTransport {
        if (result.hasResolution() || SCOPE !in result.grantedScopes ||
            result.accessToken.isNullOrEmpty()) throw DriveReconnectException()
        return DriveTransport(context, checkNotNull(result.accessToken), active, destination)
    }
}

internal class DriveReconnectException : Exception()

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

    val accountId: String? get() = prefs.getString("accountId", null)
    val folderId: String? get() = prefs.getString("folderId", null)
    val email: String? get() = prefs.getString("email", null)
    val status: String get() = prefs.getString("status", "").orEmpty()
    val lastBackupMillis: Long get() = prefs.getLong("lastMillis", 0)

    fun connect(account: DriveAccount) {
        val editor = prefs.edit()
        if (accountId != account.id) editor.clear()
        editor.putString("accountName", account.name).putString("accountId", account.id)
            .putString("email", account.email).putString("status", "Connected to Google Drive.").apply()
    }

    fun disconnect() {
        prefs.edit().clear().apply()
    }

    fun setDestination(folder: RemoteBackupFile?) {
        if (folderId == folder?.id) return
        check(prefs.edit()
            .putString("folderId", folder?.id)
            .putString("folderName", folder?.name)
            .remove("lastMillis").remove("lastGeneration").remove("fingerprints")
            .putString("status", "Backup location changed. A backup is queued.")
            .commit()) { "Could not save the backup location." }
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
                cachedFingerprints = fingerprints(repository.backupEntries())
                cachedVersion = version
            } catch (_: Exception) {
                return snapshot(null)
            }
        }
        return snapshot(cachedFingerprints)
    }

    fun snapshot(current: Map<String, String>?): DriveBackupStatus = DriveBackupStatus(
        prefs.getString("accountName", null),
        email,
        lastBackupMillis,
        status,
        current?.let(::countChanged),
        prefs.getString("folderName", null),
    )

    fun countChanged(current: Map<String, String>): Int {
        val previous = runCatching { JSONObject(prefs.getString("fingerprints", "{}").orEmpty()) }
            .getOrElse { JSONObject() }
        val updated = current.count { (id, fingerprint) -> previous.optString(id) != fingerprint }
        return updated + previous.keys().asSequence().count { it !in current }
    }

    fun complete(commit: BackupCommit, fingerprints: Map<String, String>) {
        prefs.edit()
            .putLong("lastMillis", commit.timeMillis)
            .putString("lastGeneration", commit.generationId)
            .putString("fingerprints", JSONObject(fingerprints).toString())
            .putString("status", "Backup verified.")
            .apply()
    }

    companion object {
        fun fingerprints(logs: List<BackupLog>): Map<String, String> = logs.associate { log ->
            val metadata = JSONObject()
                .put("started", log.startedAtMillis)
                .put("updated", log.updatedAtMillis)
                .put("zone", log.zoneId)
                .put("interrupted", log.interrupted)
                .put("duration", log.durationMillis ?: JSONObject.NULL)
                .put("text", log.text ?: JSONObject.NULL)
            if (log.text == null) {
                log.id to sha256(metadata.toString().byteInputStream())
            } else {
                metadata.put("draft", log.draft).put("format", log.formatJson)
                val digest = MessageDigest.getInstance("SHA-256")
                digest.update(metadata.toString().toByteArray())
                for (change in log.changes) {
                    digest.update(10.toByte())
                    digest.update(change.backupJson().toString().toByteArray())
                }
                log.id to digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
            }
        }
    }
}

/** WorkManager instantiates this worker by class name after process restart. */
class DriveBackupWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result = synchronized(DriveBackup.lock) {
        val state = DriveBackupState(applicationContext)
        val linked = state.accountId ?: return Result.success()
        if (!DriveBackup.isUnmetered(applicationContext)) return Result.retry()
        try {
            val logs = VoiceHistory.get(applicationContext).backupEntries()
            if (logs.isEmpty() && state.lastBackupMillis == 0L) {
                state.updateStatus("No local logs to back up. Restore a previous backup or add a log.")
                return Result.success()
            }
            val fingerprints = DriveBackupState.fingerprints(logs)
            if (!inputData.getBoolean(DriveBackup.VERIFY, false) &&
                state.lastBackupMillis > 0L && state.countChanged(fingerprints) == 0) {
                state.updateStatus("No local changes to back up.")
                return Result.success()
            }
            state.updateStatus("Backing up to Google Drive…")
            val archive = DriveBackup.engine(applicationContext, state) { !isStopped }.backUp(logs)
            if (state.accountId == linked && !isStopped) state.complete(archive, fingerprints)
            Result.success()
        } catch (error: Exception) {
            if (state.accountId == linked) state.updateStatus(DriveBackup.errorMessage(error))
            when (error) {
                is DriveResponseException -> if (error.rateLimited || error.status == 429 || error.status >= 500) {
                    Result.retry()
                } else {
                    Result.failure()
                }
                is IOException, is TimeoutException -> Result.retry()
                else -> Result.failure()
            }
        }
    }
}
