package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal class MigrationStageRejected(val reason: String) : IOException(
    if (reason == "checkpoint_changed") "The private stage differs from the verified checkpoint."
    else "The fixture could not accept this checkpoint.",
)

internal class MigrationStageClient(private val connection: FixtureConnection, private val session: String) {
    fun checkConnection() {
        check(request("").getString("protocol") == "staged-text-v1") { "Select the private migration fixture." }
    }

    fun send(batch: MigrationStageBatch, live: Boolean = false): Long? {
        val path = if (live) "live-batches" else "batches"
        val outcome = request("/$session/$path", batch.body)
        check(outcome.getLong("acknowledged") == batch.number) { "The fixture did not confirm the requested batch." }
        return if (outcome.has("deletedRevision")) outcome.getLong("deletedRevision") else null
    }

    fun verify(checkpoint: MigrationStageCheckpoint) {
        val proof = request("/$session/checkpoint?through=${checkpoint.through}")
        check(proof.getLong("through") == checkpoint.through && proof.getLong("sequence") == checkpoint.sequence &&
            proof.getString("manifest") == checkpoint.manifest) { "The private stage differs from the saved checkpoint." }
    }

    fun activation(checkpoint: MigrationStageCheckpoint): String? =
        activationCursor(request("/$session/activation"), checkpoint)

    fun activate(checkpoint: MigrationStageCheckpoint): String {
        val body = JSONObject().put("through", checkpoint.through).put("sequence", checkpoint.sequence)
            .put("manifest", checkpoint.manifest).toString()
        return checkNotNull(activationCursor(request("/$session/activation", body), checkpoint)) {
            "The fixture has not confirmed activation."
        }
    }

    fun stillStaged(): Boolean = request("/$session/activation").getString("state") == "staged"

    private fun activationCursor(result: JSONObject, checkpoint: MigrationStageCheckpoint): String? {
        val state = result.getString("state")
        if (state == "staged") return null
        check(result.getLong("through") == checkpoint.through && result.getLong("sequence") == checkpoint.sequence &&
            result.getString("manifest") == checkpoint.manifest) { "The fixture reported a different activation checkpoint." }
        return when (state) {
            "prepared" -> null
            "active" -> result.getString("cursor").also { check(java.util.UUID.fromString(it).toString() == it) }
            else -> error("The fixture reported an unknown activation state.")
        }
    }

    private fun request(path: String, body: String? = null): JSONObject {
        val http = URL("${connection.origin}/v1/staging-fixture$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 5_000
            http.readTimeout = 5_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status == 409) {
                val reason = http.errorStream?.bufferedReader(Charsets.UTF_8)?.use {
                    JSONObject(it.readText()).getString("error")
                } ?: "conflict"
                throw MigrationStageRejected(reason)
            }
            if (status != 200) throw IOException("The migration fixture returned HTTP $status.")
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }
}
