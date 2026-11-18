package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.IOException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.rules.TemporaryFolder
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BackupEngineTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun objectsCommitBeforeManifestAndRetryReusesCompletedObjects() {
        val (engine, drive, logs) = fixture()
        drive.failNextManifest = true
        assertThrows(IOException::class.java) { engine.backUp(logs, 1_000) }
        assertEquals(listOf("object", "object"), drive.completedRoles)
        assertEquals(emptyList<BackupGeneration>(), engine.generations())

        val first = engine.backUp(logs, 2_000)
        val repeated = engine.backUp(logs, 3_000)

        assertEquals(first, repeated)
        assertEquals(listOf("object", "object", "manifest"), drive.completedRoles)
        assertEquals(2, engine.generations().single().count)
    }

    @Test fun changedAndRevertedNotesKeepThreeGenerationsAndReusePayloads() {
        val (engine, drive, logs) = fixture()
        val first = engine.backUp(logs, 1_000)
        val changed = logs.map { log ->
            if (log.text == null) log else log.copy(text = "A later note", updatedAtMillis = 1_100)
        }
        val second = engine.backUp(changed, 1_200)
        val third = engine.backUp(logs, 1_300)

        assertEquals(listOf(third.generationId, second.generationId, first.generationId), engine.generations().map { it.id })
        assertEquals(3, drive.completedRoles.count { it == "object" })
        assertEquals(3, drive.completedRoles.count { it == "manifest" })
    }

    @Test fun restoreValidatesAndStagesEveryPayloadBeforeActivation() {
        val (engine, _, logs) = fixture()
        engine.backUp(logs, 9_000)
        val restore = BackupEngine(engineDrive, folder.newFolder("restore-cache")) { error("No existing voice files") }
        var restored = false

        restore.restore(restore.generations().single()) { entries, audio ->
            assertEquals(logs.sortedBy(BackupLog::id), entries)
            assertArrayEquals(sample, File(audio, "voice-log.m4a").readBytes())
            restored = true
        }

        assertTrue(restored)
    }

    @Test fun corruptPayloadNeverActivatesRestore() {
        val (engine, drive, logs) = fixture()
        engine.backUp(logs, 500)
        val recorded = drive.list("folder", role = "object").first { it.name.endsWith(".m4a") }
        drive.bodies[recorded.id] = byteArrayOf(0, 1, 2, 3)
        var activated = false
        val generation = engine.generations().single()

        assertThrows(IllegalArgumentException::class.java) {
            engine.restore(generation) { _, _ -> activated = true }
        }

        assertFalse(activated)
    }

    private val sample = byteArrayOf(8, 17, 29, 4)
    private lateinit var engineDrive: InMemoryDrive

    private fun fixture(): Triple<BackupEngine, InMemoryDrive, List<BackupLog>> {
        val voice = folder.newFile("voice-log.m4a").apply { writeBytes(sample) }
        val drive = InMemoryDrive()
        engineDrive = drive
        val engine = BackupEngine(drive, folder.newFolder("cache")) { voice }
        val logs = listOf(
            BackupLog("voice-log", 10, "Europe/Budapest", 2_000, true),
            BackupLog("note-log", 130, "Europe/Budapest", text = "A quiet afternoon ☀", updatedAtMillis = 300),
        )
        return Triple(engine, drive, logs)
    }

    private class InMemoryDrive : BackupRemote {
        private val files = mutableListOf<RemoteBackupFile>()
        val bodies = mutableMapOf<String, ByteArray>()
        val completedRoles = mutableListOf<String>()
        var failNextManifest = false

        override fun folder(create: Boolean) = "folder"

        override fun list(parent: String, name: String?, role: String?): List<RemoteBackupFile> =
            files.filter { parent in it.parents && (name == null || name == it.name) &&
                (role == null || role == it.properties["role"]) }

        override fun metadata(id: String): RemoteBackupFile = files.first { it.id == id }

        override fun upload(
            parent: String,
            name: String,
            mime: String,
            file: File,
            properties: Map<String, String>,
        ): RemoteBackupFile {
            val role = properties.getValue("role")
            if (role == "manifest" && failNextManifest) {
                failNextManifest = false
                throw IOException("simulated partial backup")
            }
            return RemoteBackupFile(
                "file-${files.size}", name, file.length(), file.backupSha256(),
                parents = listOf(parent), properties = properties,
            ).also {
                files.add(it)
                bodies[it.id] = file.readBytes()
                completedRoles.add(role)
            }
        }

        override fun download(id: String, destination: File, maximumBytes: Long) {
            val bytes = bodies.getValue(id)
            require(bytes.size <= maximumBytes)
            destination.writeBytes(bytes)
        }
    }
}
