package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal data class ReplacementReview(
    val journalId: String,
    val journalName: String,
    val latestAcceptedChangeAtMs: Long?,
    val oldPhoneEnrolled: Boolean,
) {
    fun json() = JSONObject().put("journalId", journalId).put("journalName", journalName)
        .put("latestAcceptedChangeAtMs", latestAcceptedChangeAtMs ?: JSONObject.NULL)
        .put("oldPhoneEnrolled", oldPhoneEnrolled)

    companion object {
        fun read(row: JSONObject) = ReplacementReview(
            row.getString("journalId").also { check(it == FIXTURE_JOURNAL) },
            row.getString("journalName").also { check(it.isNotBlank()) },
            if (row.get("latestAcceptedChangeAtMs") == JSONObject.NULL) null else
                row.getLong("latestAcceptedChangeAtMs").also { check(it >= 0) },
            row.get("oldPhoneEnrolled") as Boolean,
        )
    }
}

internal data class ReplacementAttempt(
    val origin: String,
    val installationId: String,
    val secret: String,
    val requestId: String,
    val signInUrl: String,
    val reviewProof: String? = null,
    val review: ReplacementReview? = null,
    val confirmed: Boolean = false,
    val approval: String? = null,
    val credential: String? = null,
    val expiresAtMs: Long? = null,
) {
    fun json() = JSONObject().put("origin", origin).put("installationId", installationId).put("secret", secret)
        .put("requestId", requestId).put("signInUrl", signInUrl).put("reviewProof", reviewProof)
        .put("review", review?.json()).put("confirmed", confirmed).put("approval", approval).put("credential", credential)
        .put("expiresAtMs", expiresAtMs)

    companion object {
        fun read(row: JSONObject) = ReplacementAttempt(
            row.getString("origin"), row.getString("installationId"), row.getString("secret"),
            row.getString("requestId"), row.getString("signInUrl"),
            if (row.has("reviewProof")) row.getString("reviewProof") else null,
            row.optJSONObject("review")?.let(ReplacementReview::read), row.getBoolean("confirmed"),
            if (row.has("approval")) row.getString("approval") else null,
            if (row.has("credential")) row.getString("credential") else null,
            if (row.has("expiresAtMs")) row.getLong("expiresAtMs") else null,
        )
    }
}

internal class ReplacementRejected(val status: Int, val code: String?) : IOException("Replacement journal returned HTTP $status.") {
    val terminalRequest: Boolean get() = status == 409 && code in setOf(
        "request_unavailable", "sign_in_required", "already_confirmed", "invalid_approval",
    )
    val unauthorizedInstallation: Boolean get() = status == 401 && code == "unauthorized"
    val deviceRemoved: Boolean get() = status == 401 && code == "device_removed"
}

internal class ReplacementClient(private val connection: FixtureConnection) {
    fun start(installationId: String): ReplacementAttempt {
        val response = request("/start", installation(installationId))
        val requestId = response.getString("requestId").fixtureUuid()
        val signIn = URI(response.getString("signInUrl"))
        // Keep the owner-code form at the same HTTPS origin that created this request.
        val expected = URI(connection.origin)
        check(signIn.scheme == "https" && signIn.host == expected.host &&
            (if (signIn.port == 443) -1 else signIn.port) == expected.port && signIn.userInfo == null &&
            signIn.rawPath == "/v1/replacement/browser/$requestId" && signIn.rawQuery == null && signIn.fragment == null)
        return ReplacementAttempt(connection.origin, installationId, connection.key,
            requestId, signIn.toASCIIString(),
            expiresAtMs = response.getLong("expiresAtMs").also { check(it > 0) })
    }

    fun review(attempt: ReplacementAttempt): ReplacementReview = ReplacementReview.read(request(
        "/requests/${attempt.requestId}/review?installationId=${attempt.installationId}",
        reviewProof = checkNotNull(attempt.reviewProof),
    ))

    fun cancel(attempt: ReplacementAttempt) {
        request("/requests/${attempt.requestId}/cancel", installation(attempt.installationId))
    }

    fun confirm(attempt: ReplacementAttempt): String = request(
        "/requests/${attempt.requestId}/confirm",
        installation(attempt.installationId).put("journalId", checkNotNull(attempt.review).journalId),
        reviewProof = checkNotNull(attempt.reviewProof),
    ).getString("approval").also { check(REPLACEMENT_SECRET.matches(it)) }

    fun redeem(attempt: ReplacementAttempt, enrollment: ReplacementEnrollment) {
        val body = installation(enrollment.installationId).put("journalId", enrollment.journalId)
            .put("approval", checkNotNull(attempt.approval)).put("credential", enrollment.connection.key)
        verifyEnrollment(request("/requests/${attempt.requestId}/redeem", body), enrollment)
    }

    fun verifyEnrollment(enrollment: ReplacementEnrollment) = verifyEnrollment(request("/journal"), enrollment)

    private fun verifyEnrollment(response: JSONObject, enrollment: ReplacementEnrollment) {
        check(response.get("journalId") == enrollment.journalId && response.get("installationId") == enrollment.installationId)
    }

    fun snapshot(journalId: String) = ReplacementSnapshot.verify(request("/snapshot"), journalId)

    fun changes(after: String) = ReplacementPage.read(request("/changes?after=$after&limit=25"), after)

    fun send(batch: MigrationStageBatch): ReplacementBatchOutcome? {
        val body = JSONObject(batch.body)
        val reply = request("/live-batches", body)
        check(reply.getLong("acknowledged") == batch.number)
        val outcomeFields = listOf("acceptedRevision", "conflictRevision", "deletedRevision").filter(reply::has)
        if (!body.getBoolean("final")) {
            check(outcomeFields.isEmpty())
            return null
        }
        check(outcomeFields.size == 1)
        return when (outcomeFields.single()) {
            "acceptedRevision" -> ReplacementBatchOutcome.Accepted(reply.getLong("acceptedRevision").also {
                check(it == (if (body.isNull("baseRevision")) 1L else body.getLong("baseRevision") + 1))
            })
            "conflictRevision" -> ReplacementBatchOutcome.Conflict(
                if (reply.isNull("conflictRevision")) null else revision(reply, "conflictRevision"),
            )
            else -> ReplacementBatchOutcome.Deleted(revision(reply, "deletedRevision"))
        }
    }

    private fun revision(reply: JSONObject, field: String): Long = reply.getLong(field).also { check(it > 0) }

    private fun installation(id: String) = JSONObject().put("installationId", id)

    private fun request(path: String, body: JSONObject? = null, reviewProof: String? = null): JSONObject {
        val http = URL("${connection.origin}/v1/replacement$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 5_000
            http.readTimeout = 5_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            http.setRequestProperty("X-Fixture-Sync-Version", BuildConfig.FIXTURE_SYNC_VERSION.toString())
            if (reviewProof != null) http.setRequestProperty("X-Replacement-Review-Proof", reviewProof)
            if (body != null) {
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status !in 200..299) {
                val code = if (status == 401 || status == 409) {
                    runCatching {
                        http.errorStream?.bufferedReader()?.use { reader ->
                            val text = StringBuilder()
                            while (text.length < 512) {
                                val character = reader.read()
                                if (character < 0) break
                                text.append(character.toChar())
                            }
                            JSONObject(text.toString()).getString("error")
                        }
                    }.getOrNull()
                } else null
                throw ReplacementRejected(status, code)
            }
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }
}

internal val REPLACEMENT_SECRET = Regex("[a-f0-9]{64}")
