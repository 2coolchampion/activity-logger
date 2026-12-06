package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URI
import java.security.SecureRandom
import java.util.UUID
import org.json.JSONObject

private const val stagingPath = "/v1/journal-staging"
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
    val signInUrl: String get() = "$origin$stagingPath/browser/$requestId"

    fun toJson(): JSONObject = JSONObject().put("origin", origin).put("installationId", installationId)
        .put("attemptSecret", attemptSecret).put("requestId", requestId).put("journalId", journalId)
        .put("approval", approval).put("credential", credential)

    companion object {
        fun read(row: JSONObject) = FirstPhoneAttempt(
            row.getString("origin"), row.getString("installationId"), row.getString("attemptSecret"),
            row.getString("requestId"), row.getString("journalId"), row.optString("approval").takeIf(String::isNotEmpty),
            row.optString("credential").takeIf(String::isNotEmpty),
        )
    }
}

internal class StagingRequestRejected(val status: Int, code: String?) : IOException(
    if (code == "enrollment_already_recorded") "The stage was authorized. Continue with Start private upload to recover it."
    else "The private staging service returned HTTP $status.",
)

internal class FirstPhoneStagingClient(private val connection: FixtureConnection, private val certificatePin: String? = null) {
    fun cancel(attempt: FirstPhoneAttempt) {
        val result = request("/requests/${attempt.requestId}/cancel", installation(attempt.installationId))
        check(result.getBoolean("canceled")) { "The setup cancellation could not be verified." }
    }

    fun redeem(attempt: FirstPhoneAttempt): FixtureConnection {
        val credential = checkNotNull(attempt.credential)
        val authorized = checkNotNull(stagingConnection(attempt.origin, credential))
        val client = FirstPhoneStagingClient(authorized, certificatePin)
        val sessionPath = "/sessions/${attempt.requestId}"
        val existing = try {
            client.request(sessionPath)
        } catch (failure: StagingRequestRejected) {
            if (failure.status != 401) throw failure
            null
        }
        if (existing == null) {
            // A committed response can be lost. Once the credential is persisted,
            // subsequent attempts consult the same session before reusing approval.
            val result = request("/requests/${attempt.requestId}/redeem", installation(attempt.installationId)
                .put("journalId", attempt.journalId).put("approval", checkNotNull(attempt.approval))
                .put("credential", credential))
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
        val attempt = FirstPhoneAttempt(connection.origin, installationId, connection.key, id, journal)
        check(result.getString("signInUrl") == attempt.signInUrl) { "The staging sign-in link has an unexpected origin." }
        return attempt
    }

    fun approve(attempt: FirstPhoneAttempt, enteredCode: String): FirstPhoneAttempt {
        check(BuildConfig.ENABLE_HANDSET_REHEARSAL)
        val code = enteredCode.trim()
        require(stagingSecretPattern.matches(code)) { "Enter the 64-character owner code shown by the rehearsal host." }
        val approved = request("/browser/${attempt.requestId}", formCode = code)
        check(approved.getString("requestId") == attempt.requestId)
        val approval = approved.getString("approval")
        check(stagingSecretPattern.matches(approval))
        return attempt.copy(approval = approval)
    }

    private fun verifySession(attempt: FirstPhoneAttempt, result: JSONObject) {
        check(result.getString("journalId") == attempt.journalId && result.getString("sessionId") == attempt.requestId) {
            "The staging service selected a different journal or session."
        }
    }

    private fun request(path: String, body: JSONObject? = null, formCode: String? = null): JSONObject {
        val http = openStagingHttps(connection, "$stagingPath$path", certificatePin)
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 5_000
            http.readTimeout = 5_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            if (body != null || formCode != null) {
                val bytes = (if (formCode == null) body.toString() else "code=$formCode").toByteArray(Charsets.UTF_8)
                http.requestMethod = "POST"
                http.doOutput = true
                if (formCode == null) {
                    http.setRequestProperty("Content-Type", "application/json")
                } else {
                    http.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
                    http.setRequestProperty("Accept", "application/json")
                    http.setRequestProperty("Origin", connection.origin)
                }
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status != 200) {
                val code = if (status == 409) runCatching {
                    http.errorStream?.bufferedReader()?.use { reader ->
                        val text = CharArray(512)
                        val count = reader.read(text)
                        if (count > 0) JSONObject(String(text, 0, count)).getString("error") else null
                    }
                }.getOrNull() else null
                if (formCode != null && status == 401) throw IOException("The rehearsal owner code or session was rejected.")
                throw StagingRequestRejected(status, code)
            }
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }

    private fun installation(id: String) = JSONObject().put("installationId", id)
}

internal fun stagingConnection(origin: String, key: String): FixtureConnection? {
    val connection = FixtureConnection.parse(origin, key) ?: return null
    // The disposable rehearsal may only send journal content through local HTTPS.
    val uri = URI(connection.origin)
    return connection.takeIf { uri.host == "127.0.0.1" && uri.port in 1..65535 }
}

internal fun newStagingSecret(): String = ByteArray(32).also { SecureRandom().nextBytes(it) }
    .joinToString("") { "%02x".format(it) }
