package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import com.google.android.gms.common.api.ApiException
import java.io.IOException
import java.time.Instant
import java.util.concurrent.TimeoutException

internal data class BackupConnection(
    val internet: Boolean = false,
    val validated: Boolean = false,
    val unmetered: Boolean = false,
    val transports: String = "none",
) {
    fun canUpload(allowMetered: Boolean = false): Boolean =
        internet && validated && (unmetered || allowMetered)

    val description: String
        get() =
            when {
                !internet -> "No internet connection."
                !validated -> "Android is still checking this connection for internet access."
                unmetered -> "Unmetered connection available."
                else -> "Android marks this connection as metered."
            }

    override fun toString() =
        "transport=$transports internet=$internet validated=$validated unmetered=$unmetered"

    companion object {
        fun current(context: Context): BackupConnection {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val caps =
                manager.getNetworkCapabilities(manager.activeNetwork) ?: return BackupConnection()
            val transports =
                listOf(
                        NetworkCapabilities.TRANSPORT_WIFI to "wifi",
                        NetworkCapabilities.TRANSPORT_CELLULAR to "cellular",
                        NetworkCapabilities.TRANSPORT_ETHERNET to "ethernet",
                        NetworkCapabilities.TRANSPORT_VPN to "vpn",
                    )
                    .filter { caps.hasTransport(it.first) }
                    .joinToString(",") { it.second }
                    .ifEmpty { "other" }
            return BackupConnection(
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
                transports,
            )
        }
    }
}

internal class BackupDiagnostics(private val context: Context) {
    private val preferences =
        context.getSharedPreferences("drive-backup-diagnostics", Context.MODE_PRIVATE)

    fun record(event: BackupEvent, detail: String = "") =
        synchronized(lock) {
            val previous =
                preferences
                    .getString("events", "")
                    .orEmpty()
                    .lineSequence()
                    .filter(String::isNotEmpty)
            val line =
                "${Instant.now()} ${event.label}${if (detail.isEmpty()) "" else " · $detail"}"
            preferences
                .edit()
                .putString("events", (previous + line).toList().takeLast(16).joinToString("\n"))
                .apply()
        }

    fun report(
        state: DriveBackupState,
        connection: BackupConnection,
        work: String,
        pending: Int?,
    ): String = buildString {
        val version = context.packageManager.getPackageInfo(context.packageName, 0).versionName
        appendLine("Activity Logger $version · Android API ${Build.VERSION.SDK_INT}")
        appendLine("Drive connected: ${state.accountId != null}")
        appendLine("Network: $connection")
        appendLine("Pending changes: ${pending ?: "unknown"}")
        val verified = state.lastBackupMillis.takeIf { it > 0 }?.let(Instant::ofEpochMilli)
        appendLine("Last verified backup: ${verified ?: "none"}")
        appendLine(work)
        append(preferences.getString("events", "").orEmpty())
    }

    private companion object {
        val lock = Any()
    }
}

internal enum class BackupEvent(val label: String) {
    QUEUED("Queued"),
    WAITING("Waiting for network"),
    STARTED("Started"),
    NO_CHANGES("No changes"),
    PAUSED("Paused by scheduler"),
    VERIFIED("Verified"),
    FAILED("Failed"),
}

internal fun backupErrorCode(error: Exception): String =
    when (error) {
        is DriveReconnectException ->
            (error.cause as? ApiException)?.let { "drive-auth-${it.statusCode}" } ?: "drive-auth"
        is DriveResponseException -> "drive-http-${error.status}"
        is TimeoutException -> "timeout"
        is BackupNetworkChanged -> "network-changed"
        is IOException -> "network-or-file"
        is IllegalArgumentException -> "invalid-data"
        is IllegalStateException -> "verification-or-state"
        else -> "unexpected-error"
    }
