package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.net.Uri
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import javax.net.ssl.HttpsURLConnection

internal class FixtureConnection private constructor(
    val origin: String,
    val key: String,
    private val firstOrigin: String,
) {
    fun save(context: Context): FixtureConnection {
        val saved = FixtureConnection(origin, key, load(context)?.firstOrigin ?: origin)
        val file = connectionFile(context)
        val output = file.startWrite()
        try {
            output.write(JSONObject().put("origin", origin).put("key", key)
                .put("firstOrigin", saved.firstOrigin).toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
        return saved
    }

    fun databaseFile(context: Context): File {
        if (origin == firstOrigin) return FixtureSyncStore.defaultFile(context)
        val hash = MessageDigest.getInstance("SHA-256").digest(origin.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        return File(context.noBackupFilesDir, "synthetic-sync-$hash.db")
    }

    companion object {
        fun load(context: Context): FixtureConnection? = runCatching {
            val saved = JSONObject(connectionFile(context).readFully().toString(Charsets.UTF_8))
            val connection = parse(saved.getString("origin"), saved.getString("key")) ?: return null
            // Older previews used the original shared path for the first configured fixture.
            FixtureConnection(connection.origin, connection.key, saved.optString("firstOrigin", connection.origin))
        }.getOrNull()

        fun parse(origin: String, key: String): FixtureConnection? {
            val canonicalOrigin = httpsOrigin(origin) ?: return null
            val credential = key.trim()
            if (!Regex("[a-f0-9]{64}").matches(credential)) return null
            return FixtureConnection(canonicalOrigin, credential, canonicalOrigin)
        }

        fun httpsOrigin(origin: String): String? {
            val uri = runCatching { URI(origin.trim()) }.getOrNull() ?: return null
            if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null ||
                uri.path !in listOf("", "/") || uri.query != null || uri.fragment != null) return null
            val host = uri.host.lowercase(Locale.ROOT)
            val port = if (uri.port == 443) -1 else uri.port
            return URI("https", null, host, port, null, null, null).toASCIIString()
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
        try {
            syncJournal(store)
        } catch (_: UpdateRequired) {
            store.setRejectedSyncVersion(BuildConfig.FIXTURE_SYNC_VERSION)
        }
    }

    private fun syncJournal(store: FixtureSyncStore) {
        while (pullPage(store)) { /* Fetch accepted changes before replaying local writes. */ }
        if (store.rejectedSyncVersion() != null) store.setRejectedSyncVersion(null)
        var next = store.nextRequest() ?: return
        while (true) {
            val response = request("/operations", next.payload)
            val outcome = when (response.getString("kind")) {
                "accepted" -> FixtureOutcome.Accepted(response.getJSONObject("note").version())
                "conflict" -> FixtureOutcome.Conflict(response.optJSONObject("note")?.version(), response.getString("incomingText"))
                "deleted" -> FixtureOutcome.Deleted(response.getJSONObject("tombstone").tombstone(), response.getString("incomingText"))
                else -> throw IOException("Unknown fixture outcome")
            }
            // Persist the pause before discarding a committed reply to keep a restart from retrying early.
            if (store.dropReplyIfArmed()) return
            store.finish(next, outcome)
            next = store.nextRequest() ?: break
        }
        while (pullPage(store)) { /* Apply and checkpoint one complete page at a time. */ }
    }

    internal fun pullPage(store: FixtureSyncStore, limit: Int = 25): Boolean {
        val after = store.cursor()
        val response = try {
            request("/changes?limit=$limit" + (after?.let { "&after=${Uri.encode(it)}" } ?: ""))
        } catch (_: ResyncRequired) {
            val snapshot = request("/snapshot")
            val checkpoint = snapshot.cursor()
            check(checkpoint != null && checkpoint != after)
            store.applySnapshot(after, FixtureServerSnapshot(
                snapshot.readRows("notes") { it.version() },
                snapshot.readRows("retired") { it.tombstone() },
                checkpoint,
            ))
            return true
        }
        val page = FixturePage(
            response.readRows("changes") { if (it.optBoolean("deleted")) it.tombstone() else it.version() },
            response.cursor(),
            response.getBoolean("more"),
        )
        check(if (page.changes.isEmpty()) page.cursor == after else page.cursor != null && page.cursor != after)
        check(!page.more || page.changes.isNotEmpty())
        store.applyPage(after, page)
        return page.more
    }

    fun readEnrolledSnapshot() = request("/snapshot")

    fun readEnrolledPage(after: String) = request("/changes?after=${Uri.encode(after)}")

    private fun request(path: String, payload: String? = null): JSONObject {
        val http = URL("${connection.origin}/v1/fixture$path").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 5_000
            http.readTimeout = 5_000
            http.setRequestProperty("Authorization", "Bearer ${connection.key}")
            http.setRequestProperty("X-Fixture-Sync-Version", BuildConfig.FIXTURE_SYNC_VERSION.toString())
            if (payload != null) {
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            }
            val status = http.responseCode
            if (status == 426 || status == 410 && path.startsWith("/changes?")) {
                val code = http.errorStream?.bufferedReader(Charsets.UTF_8)?.use { JSONObject(it.readText()).optString("error") }
                if (status == 426 && code == "update_required") throw UpdateRequired()
                if (status == 410 && code == "resync_required") throw ResyncRequired()
            }
            if (status != 200) throw IOException("Fixture server returned HTTP $status")
            return http.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }

    private class ResyncRequired : IOException()
    private class UpdateRequired : IOException()

    private fun <T> JSONObject.readRows(name: String, read: (JSONObject) -> T): List<T> {
        val rows = getJSONArray(name)
        return List(rows.length()) { read(rows.getJSONObject(it)) }
    }

    private fun JSONObject.cursor(): String? = if (get("cursor") == JSONObject.NULL) null else getString("cursor")

    private fun JSONObject.tombstone(): FixtureTombstone = FixtureTombstone(getString("noteId"), getInt("revision"))
        .also { check(getBoolean("deleted") && it.revision > 0) }

    private fun JSONObject.version(): FixtureVersion = FixtureVersion(getString("noteId"), getInt("revision"), getString("text"))
        .also { check(it.text in fixtureTexts && it.revision > 0) }
}
