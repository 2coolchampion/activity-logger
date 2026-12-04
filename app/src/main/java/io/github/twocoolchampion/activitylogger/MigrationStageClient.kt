package io.github.twocoolchampion.activitylogger

import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal class MigrationStageClient(private val connection: FixtureConnection, private val session: String) {
    fun checkConnection() {
        check(request("").getString("protocol") == "staged-text-v1") { "Select the private migration fixture." }
    }

    fun send(batch: MigrationStageBatch) {
        check(request("/$session/batches", batch.body).getLong("acknowledged") == batch.number) {
            "The fixture did not confirm the requested batch."
        }
    }

    fun verify(checkpoint: MigrationStageCheckpoint) {
        val proof = request("/$session/checkpoint?through=${checkpoint.through}")
        check(proof.getLong("through") == checkpoint.through && proof.getLong("sequence") == checkpoint.sequence &&
            proof.getString("manifest") == checkpoint.manifest) { "The private stage differs from the saved checkpoint." }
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
            if (status != 200) throw IOException("The migration fixture returned HTTP $status.")
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }
}
