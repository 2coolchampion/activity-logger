package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal class MigrationStageRejected(val reason: String, val status: Int = 409) : IOException(
    when (reason) {
        "checkpoint_changed" -> "The private stage differs from the verified checkpoint."
        "finish_conflict" -> "Cloud sync has a different recorded sync state."
        "device_removed" -> "Cloud access was removed. Notes stay on this device."
        "unauthorized" -> "Cloud sync authorization was rejected. Notes stay on this device."
        "not_found" -> "Cloud sync is unavailable on this server. Notes stay on this device."
        "batch_size" -> "A note is too large to upload to cloud sync. Notes stay on this device."
        "invalid_batch", "invalid_checkpoint", "invalid_receipt" -> "Cloud sync rejected this request. Notes stay on this device."
        else -> when (status) {
            401, 403 -> "Cloud sync authorization was rejected. Notes stay on this device."
            404 -> "Cloud sync is unavailable on this server. Notes stay on this device."
            413 -> "A note is too large to upload to cloud sync. Notes stay on this device."
            400 -> "Cloud sync rejected this request. Notes stay on this device."
            else -> "Cloud sync could not accept this checkpoint."
        }
    },
)

internal fun migrationStageFailure(status: Int, reason: String?): IOException = when {
    status in 400..499 && status != 408 && status != 429 -> MigrationStageRejected(reason ?: "http_$status", status)
    else -> IOException("Cloud sync returned HTTP $status.")
}

internal data class MigrationBatchReceipt(val deletedRevision: Long?, val conflictRevision: Long? = null)

internal open class MigrationStageClient(
    private val connection: FixtureConnection,
    private val session: String,
    private val releaseRehearsal: Boolean = false,
) {
    fun checkConnection() {
        check(request("").getString("protocol") == "staged-text-v1") { "Select the private migration fixture." }
    }

    open fun send(batch: MigrationStageBatch, live: Boolean = false): MigrationBatchReceipt {
        val path = if (live) "live-batches" else "batches"
        return readBatchReceipt(batch, request("/$session/$path", batch.body))
    }

    open fun cancel() {
        val outcome = finish("cancel")
        check(outcome.getString("state") == "cancelled") { "Cloud sync has not confirmed cancellation." }
    }

    open fun rollback(): MigrationRollbackReceipt {
        val outcome = finish("rollback")
        check(outcome.getString("state") == "rolled_back") { "Cloud sync has not confirmed rollback." }
        return MigrationRollbackReceipt(outcome.getLong("through").also { check(it >= 0) },
            outcome.getString("cursor").also { check(java.util.UUID.fromString(it).toString() == it) })
    }

    private fun finish(path: String): JSONObject {
        val recorded = request("/$session/finish")
        return if (recorded.getString("state") == "open") request("/$session/$path", "{}") else recorded
    }

    open fun reconcile(batch: MigrationStageBatch): MigrationBatchReceipt? {
        val body = JSONObject().put("number", batch.number).put("digest", sha256(batch.body.byteInputStream())).toString()
        val outcome = request("/$session/reconcile", body)
        if (outcome.has("committed") && !outcome.getBoolean("committed")) return null
        return readBatchReceipt(batch, outcome)
    }

    private fun readBatchReceipt(batch: MigrationStageBatch, outcome: JSONObject): MigrationBatchReceipt {
        check(outcome.getLong("acknowledged") == batch.number) { "Cloud sync did not confirm the requested batch." }
        val deleted = if (outcome.has("deletedRevision")) outcome.getLong("deletedRevision") else null
        val conflict = if (outcome.has("conflictRevision")) outcome.getLong("conflictRevision") else null
        check(deleted == null || conflict == null)
        return MigrationBatchReceipt(deleted, conflict)
    }

    fun verify(checkpoint: MigrationStageCheckpoint) {
        val proof = request("/$session/checkpoint?through=${checkpoint.through}")
        check(proof.getLong("through") == checkpoint.through && proof.getLong("sequence") == checkpoint.sequence &&
            proof.getString("manifest") == checkpoint.manifest) { "The private stage differs from the saved checkpoint." }
    }

    open fun reconcileActivation(checkpoint: MigrationStageCheckpoint, onCheckpointChanged: () -> Unit): String {
        try {
            return activationCursor(request("/$session/activation"), checkpoint) ?: activate(checkpoint)
        } catch (rejected: MigrationStageRejected) {
            if (rejected.reason == "checkpoint_changed" && request("/$session/activation").getString("state") == "staged") {
                onCheckpointChanged()
            }
            throw rejected
        }
    }

    private fun activate(checkpoint: MigrationStageCheckpoint): String {
        val body = JSONObject().put("through", checkpoint.through).put("sequence", checkpoint.sequence)
            .put("manifest", checkpoint.manifest).toString()
        return checkNotNull(activationCursor(request("/$session/activation", body), checkpoint)) {
            "Cloud sync has not confirmed activation."
        }
    }

    private fun activationCursor(result: JSONObject, checkpoint: MigrationStageCheckpoint): String? {
        val state = result.getString("state")
        if (state == "staged") return null
        check(result.getLong("through") == checkpoint.through && result.getLong("sequence") == checkpoint.sequence &&
            result.getString("manifest") == checkpoint.manifest) { "Cloud sync reported a different activation checkpoint." }
        return when (state) {
            "prepared" -> null
            "active" -> result.getString("cursor").also { check(java.util.UUID.fromString(it).toString() == it) }
            else -> error("Cloud sync reported an unknown activation state.")
        }
    }

    private fun request(path: String, body: String? = null): JSONObject {
        val base = if (releaseRehearsal) "/v1/journal-staging/sessions" else "/v1/staging-fixture"
        val http = URL("${connection.origin}$base$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 10_000
            http.readTimeout = 15_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            http.setRequestProperty("X-Fixture-Sync-Version", BuildConfig.FIXTURE_SYNC_VERSION.toString())
            http.setRequestProperty("X-Migration-Conflict-Receipts", "1")
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status != 200) {
                val reason = if (status in 400..499 && status != 408 && status != 429) {
                    runCatching {
                        http.errorStream?.bufferedReader(Charsets.UTF_8)?.use {
                            JSONObject(it.readText()).optString("error").takeIf(String::isNotEmpty)
                        }
                    }.getOrNull()
                } else null
                throw migrationStageFailure(status, reason)
            }
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }
}
