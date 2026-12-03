package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.net.Uri
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal class FixtureConnection private constructor(val origin: String, val key: String) {
    fun save(context: Context) {
        val file = connectionFile(context)
        val output = file.startWrite()
        try {
            output.write(JSONObject().put("origin", origin).put("key", key).toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }

    companion object {
        fun load(context: Context): FixtureConnection? = runCatching {
            val saved = JSONObject(connectionFile(context).readFully().toString(Charsets.UTF_8))
            parse(saved.getString("origin"), saved.getString("key"))
        }.getOrNull()

        fun parse(origin: String, key: String): FixtureConnection? {
            val uri = runCatching { URI(origin.trim()) }.getOrNull() ?: return null
            val credential = key.trim()
            if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null ||
                uri.path !in listOf("", "/") || uri.query != null || uri.fragment != null ||
                !Regex("[a-f0-9]{64}").matches(credential)) return null
            return FixtureConnection(uri.toString().removeSuffix("/"), credential)
        }

        private fun connectionFile(context: Context) = AtomicFile(File(context.noBackupFilesDir, "synthetic-sync-connection.json"))
    }
}

/** Uses only the fixture protocol over HTTPS. */
internal class FixtureSyncClient(private val connection: FixtureConnection) {
    fun checkConnection() {
        val response = request("")
        check(response.getString("journal") == FIXTURE_JOURNAL && response.getString("client") == "a")
    }

    fun sync(store: FixtureSyncStore) {
        if (store.paused()) return
        while (true) {
            val next = store.nextRequest() ?: break
            val response = request("/operations", next.payload)
            val outcome = when (response.getString("kind")) {
                "accepted" -> FixtureOutcome.Accepted(response.getJSONObject("note").version())
                "conflict" -> FixtureOutcome.Conflict(response.optJSONObject("note")?.version(), response.getString("incomingText"))
                else -> throw IOException("Unknown fixture outcome")
            }
            // Fault at the transport boundary after the Worker answered with a committed revision.
            // Persist the pause before discarding the reply so neither a reconnect nor restart retries early.
            if (outcome is FixtureOutcome.Accepted && store.dropReplyIfArmed()) return
            store.finish(next, outcome)
        }
        while (pullPage(store)) { /* Apply and checkpoint one complete page at a time. */ }
    }

    internal fun pullPage(store: FixtureSyncStore, limit: Int = 25): Boolean {
        val after = store.cursor()
        val response = request("/changes?limit=$limit" + (after?.let { "&after=${Uri.encode(it)}" } ?: ""))
        val rows = response.getJSONArray("changes")
        val page = FixturePage(
            List(rows.length()) { rows.getJSONObject(it).version() },
            if (response.isNull("cursor")) null else response.getString("cursor"),
            response.getBoolean("more"),
        )
        check(if (page.changes.isEmpty()) page.cursor == after else page.cursor != null && page.cursor != after)
        check(!page.more || page.changes.isNotEmpty())
        store.applyPage(after, page)
        return page.more
    }

    private fun request(path: String, payload: String? = null): JSONObject {
        val http = URL("${connection.origin}/v1/fixture$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 5_000
            http.readTimeout = 5_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            if (payload != null) {
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            }
            if (http.responseCode != 200) throw IOException("Fixture server returned HTTP ${http.responseCode}")
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }

    private fun JSONObject.version(): FixtureVersion = FixtureVersion(getString("noteId"), getInt("revision"), getString("text"))
        .also { check(it.text in fixtureTexts && it.revision > 0) }
}
