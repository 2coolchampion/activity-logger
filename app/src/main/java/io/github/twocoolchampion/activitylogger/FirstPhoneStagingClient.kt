package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URI
import java.net.URL
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal class CloudSyncConnection private constructor(val origin: String, val key: String) {
    companion object {
        fun parse(origin: String, key: String): CloudSyncConnection? {
            val canonicalOrigin = httpsOrigin(origin) ?: return null
            val credential = key.trim()
            if (!stagingSecretPattern.matches(credential)) return null
            return CloudSyncConnection(canonicalOrigin, credential)
        }

        fun httpsOrigin(origin: String): String? {
            val uri = runCatching { URI(origin.trim()) }.getOrNull() ?: return null
            if (
                uri.scheme != "https" ||
                    uri.host.isNullOrEmpty() ||
                    uri.userInfo != null ||
                    uri.path !in listOf("", "/") ||
                    uri.query != null ||
                    uri.fragment != null
            )
                return null
            val host = uri.host.lowercase(Locale.ROOT)
            val port = if (uri.port == 443) -1 else uri.port
            return URI("https", null, host, port, null, null, null).toASCIIString()
        }
    }
}

private const val stagingPath = "/v1/journal-staging"
internal const val PRODUCTION_ORIGIN =
    "https://activity-logger-agent-access.franvidicek.workers.dev"
internal const val STAGING_CALLBACK = "io.github.twocoolchampion.activitylogger.staging"
internal val stagingSecretPattern = Regex("[a-f0-9]{64}")
private val journalIdPattern = Regex("[A-Za-z0-9_-]{1,128}")

internal data class FirstPhoneAttempt(
    val origin: String,
    val installationId: String,
    val attemptSecret: String,
    val requestId: String,
    val journalId: String,
    val approval: String? = null,
    val credential: String? = null,
) {
    val signInUrl: String
        get() = "$origin$stagingPath/browser/$requestId"

    fun toJson(): JSONObject =
        JSONObject()
            .put("origin", origin)
            .put("installationId", installationId)
            .put("attemptSecret", attemptSecret)
            .put("requestId", requestId)
            .put("journalId", journalId)
            .put("approval", approval)
            .put("credential", credential)

    companion object {
        fun read(row: JSONObject) =
            FirstPhoneAttempt(
                row.getString("origin"),
                row.getString("installationId"),
                row.getString("attemptSecret"),
                row.getString("requestId"),
                row.getString("journalId"),
                row.optString("approval").takeIf(String::isNotEmpty),
                row.optString("credential").takeIf(String::isNotEmpty),
            )
    }
}

internal class StagingRequestRejected(val status: Int, val code: String?) :
    IOException(stagingRejectionMessage(status, code))

internal fun stagingRejectionMessage(status: Int, code: String?): String =
    when {
        status == 409 && code == "invalid_approval" ->
            "Sign-in approval expired (5-minute limit). Tap Cancel setup and Sign in as owner again."
        code == "enrollment_already_recorded" ->
            "The stage was authorized. Continue with Start private upload to recover it."
        else -> "The private staging service returned HTTP $status."
    }

internal fun parseStagingErrorCode(status: Int, errorBody: String?): String? {
    if (status != 409 || errorBody.isNullOrBlank()) return null
    return runCatching {
            val json = JSONObject(errorBody)
            if (json.isNull("error")) null else json.optString("error").takeIf(String::isNotEmpty)
        }
        .getOrNull()
}

internal class FirstPhoneStagingClient(private val connection: CloudSyncConnection) {
    fun cancel(attempt: FirstPhoneAttempt) {
        val result =
            request("/requests/${attempt.requestId}/cancel", installation(attempt.installationId))
        check(result.getBoolean("canceled")) { "The setup cancellation could not be verified." }
    }

    fun redeem(attempt: FirstPhoneAttempt): CloudSyncConnection {
        val credential = checkNotNull(attempt.credential)
        val authorized = checkNotNull(stagingConnection(attempt.origin, credential))
        val client = FirstPhoneStagingClient(authorized)
        val sessionPath = "/sessions/${attempt.requestId}"
        val existing =
            try {
                client.request(sessionPath)
            } catch (failure: StagingRequestRejected) {
                if (failure.status != 401) throw failure
                null
            }
        if (existing == null) {
            // A committed response can be lost. Once the credential is persisted,
            // subsequent attempts consult the same session before reusing approval.
            val result =
                request(
                    "/requests/${attempt.requestId}/redeem",
                    installation(attempt.installationId)
                        .put("journalId", attempt.journalId)
                        .put("approval", checkNotNull(attempt.approval))
                        .put("credential", credential),
                )
            verifySession(attempt, result)
        } else {
            verifySession(attempt, existing)
            check(existing.getString("protocol") == "staged-text-v1")
        }
        return authorized
    }

    fun start(installationId: String): FirstPhoneAttempt {
        val result = request("/start", installation(installationId))
        val id = result.getString("requestId")
        val journal = result.getString("journalId")
        check(UUID.fromString(id).toString() == id && journalIdPattern.matches(journal))
        val attempt =
            FirstPhoneAttempt(connection.origin, installationId, connection.key, id, journal)
        check(result.getString("signInUrl") == attempt.signInUrl) {
            "The staging sign-in link has an unexpected origin."
        }
        return attempt
    }

    private fun verifySession(attempt: FirstPhoneAttempt, result: JSONObject) {
        check(
            result.getString("journalId") == attempt.journalId &&
                result.getString("sessionId") == attempt.requestId
        ) {
            "The staging service selected a different journal or session."
        }
    }

    private fun request(path: String, body: JSONObject? = null): JSONObject {
        val http =
            URL("${connection.origin}$stagingPath$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 10_000
            http.readTimeout = 15_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            if (body != null) {
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status != 200) {
                val errorBody =
                    if (status == 409)
                        runCatching {
                                http.errorStream?.bufferedReader(Charsets.UTF_8)?.use { reader ->
                                    val text = CharArray(512)
                                    val count = reader.read(text)
                                    if (count > 0) String(text, 0, count) else null
                                }
                            }
                            .getOrNull()
                    else null
                throw StagingRequestRejected(status, parseStagingErrorCode(status, errorBody))
            }
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }

    private fun installation(id: String) = JSONObject().put("installationId", id)
}

internal fun stagingConnection(origin: String, key: String): CloudSyncConnection? {
    val connection = CloudSyncConnection.parse(origin, key) ?: return null
    return connection.takeIf { it.origin == PRODUCTION_ORIGIN }
}

internal fun newStagingSecret(): String =
    ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
