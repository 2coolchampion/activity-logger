package io.github.twocoolchampion.activitylogger

import android.app.Instrumentation
import android.content.ClipboardManager
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import android.accessibilityservice.AccessibilityServiceInfo
import java.io.File
import java.security.KeyStore
import java.security.cert.CertificateFactory
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

/** Each phase runs in a newly launched target process with the same disposable fixture files. */
internal class FixtureSyncProbe(private val probe: Instrumentation, private val args: Bundle) {
    private val context = probe.targetContext
    private val app = context.applicationContext as ActivityLoggerApplication
    private val automation = probe.uiAutomation
    private val store by lazy { app.fixtureSyncStore(checkNotNull(FixtureConnection.load(context))) }

    fun run(phase: String) {
        val cert = Base64.decode(args.getString("fixture_cert"), Base64.DEFAULT)
        trustFixtureCertificate(cert)
        if (phase == "configure") {
            SQLiteDatabase.deleteDatabase(File(context.noBackupFilesDir, "fixture-probe-pages.db"))
            val connection = checkNotNull(FixtureConnection.parse(
                args.getString("fixture_origin").orEmpty(), args.getString("fixture_key").orEmpty(),
            ))
            FixtureSyncClient(connection).checkConnection()
            val saved = connection.save(context)
            SQLiteDatabase.deleteDatabase(saved.databaseFile(context))
            store.pause(true)
            return
        }
        if (phase.startsWith("page-")) {
            verifyPage(phase)
            return
        }
        if (phase == "delete-pull-tombstone" || phase == "delete-snapshot") {
            verifyDeletedCatchUp(phase)
            return
        }
        val info = automation.serviceInfo
        info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        automation.serviceInfo = info
        val activity = probe.startActivitySync(Intent(context, FixtureSyncActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            when (phase) {
                "create" -> {
                    edit("Add text note", "Walked 5 minutes.")
                    node("Saved on this device")
                    reopen("Walked 5 minutes.")
                }
                "initial-sync" -> {
                    click("Resume sync")
                    node("Synced · revision 1")
                    click("Pause sync")
                    node("Resume sync")
                }
                "offline-edit" -> {
                    node("Resume sync")
                    edit("Walked 5 minutes.", "Walked 10 minutes.")
                    node("Saved on this device")
                }
                "drop-reply" -> {
                    node("Saved on this device")
                    reopen("Walked 10 minutes.")
                    click("Drop next reply")
                    node("Next write reply will be dropped.")
                    click("Resume sync")
                    node("Retry saved write")
                    node("Saved on this device")
                }
                "retry" -> {
                    node("Saved on this device")
                    click("Retry saved write")
                    node("Synced · revision 2")
                    click("Pause sync")
                    node("Resume sync")
                    edit("Walked 10 minutes.", "Walked 20 minutes.")
                    node("Saved on this device")
                }
                "overlap" -> {
                    node("Saved on this device")
                    click("Resume sync")
                    node("Synced · revision 3")
                    node("Review versions")
                }
                "recover" -> {
                    node("Walked 15 minutes.")
                    click("Review versions")
                    node("Accepted version · revision 3")
                    node("Walked 20 minutes.")
                    copy("Copy accepted version", "Walked 15 minutes.")
                    copy("Copy offline edit", "Walked 20 minutes.")
                }
                "update-blocked-edit" -> {
                    click("Resume sync")
                    node("Update required to sync")
                    node("Update app")
                    edit("Walked 5 minutes.", "Walked 10 minutes.")
                    node("Saved on this device")
                }
                "update-offline-restart" -> {
                    node("Update required to sync")
                    node("Update app")
                    node("Saved on this device")
                    reopen("Walked 10 minutes.")
                    click("Drop next reply")
                    node("Next write reply will be dropped.")
                }
                "update-revoked" -> {
                    node("Saved on this device")
                    reopen("Walked 10 minutes.")
                    node("Saved on this device")
                    click("Sync now")
                    node("Couldn’t reach the fixture. The saved note is still on this device.")
                    check(!isVisible("Update required to sync"))
                    check(!isVisible("Update app"))
                }
                "update-replay" -> {
                    node("Retry saved write")
                    node("Walked 15 minutes.")
                    node("Walked 10 minutes.")
                    node("Saved on this device")
                }
                "update-retry" -> {
                    click("Retry saved write")
                    node("Walked 15 minutes.")
                    node("Synced · revision 2")
                    reopen("Walked 10 minutes.")
                    node("Synced · revision 2")
                    check(!isVisible("Update required to sync"))
                    check(!isVisible("Saved on this device"))
                }
                "delete-offline-edit" -> {
                    node("Synced · revision 3")
                    click("Pause sync")
                    node("Resume sync")
                    edit("Walked 15 minutes.", "Walked 10 minutes.")
                    node("Saved on this device")
                }
                "delete-drop-reply" -> {
                    node("Resume sync")
                    click("Drop next reply")
                    node("Next write reply will be dropped.")
                    click("Resume sync")
                    node("Retry saved write")
                    check(store.notes().single().text == "Walked 15 minutes.")
                    check(store.notes().single().revision == 2)
                    check(store.nextRequest()?.text == "Walked 10 minutes.")
                    check(store.deletedRecoveries().single().incomingText == "Walked 20 minutes.")
                }
                "delete-retry" -> {
                    click("Retry saved write")
                    awaitCondition("the recovered deleted edit") { store.deletedRecoveries().size == 2 }
                    check(store.nextRequest() == null)
                    check(store.notes().single().text == "Walked 15 minutes.")
                    click("Pause sync")
                    node("Resume sync")
                }
                "delete-recover" -> {
                    check(store.notes().single().text == "Walked 15 minutes.")
                    val recovered = store.deletedRecoveries()
                    check(recovered.map { it.incomingText } == listOf("Walked 10 minutes.", "Walked 20 minutes."))
                    check(recovered.first().accepted == null && recovered.last().accepted?.text == "Walked 15 minutes.")
                    click("Recover deleted edits")
                    node("Walked 10 minutes.")
                    copy("Copy offline edit", "Walked 10 minutes.")
                    click("Save as new note")
                    awaitNode("prefilled recovery text") { it.isEditable && it.text?.toString() == "Walked 10 minutes." }
                    click("Done")
                    node("Saved on this device")
                    check(store.nextRequest()?.baseRevision == null)
                }
                "delete-save-new" -> {
                    click("Resume sync")
                    node("Synced · revision 1")
                    check(store.notes().map { it.text }.toSet() == setOf("Walked 10 minutes.", "Walked 15 minutes."))
                }
                else -> error("Unknown fixture probe phase")
            }
        } finally {
            probe.runOnMainSync { activity.finish() }
        }
    }

    private fun verifyPage(phase: String) {
        val client = FixtureSyncClient(checkNotNull(FixtureConnection.load(context)))
        val path = File(context.noBackupFilesDir, "fixture-probe-pages.db")
        FixtureSyncStore(context, path).use { store ->
            if (phase == "page-first") {
                check(store.cursor() == null)
                check(client.pullPage(store, limit = 1))
                check(store.notes().single().text == "Walked 5 minutes.")
            } else {
                check(store.cursor() != null)
                check(store.notes().single().revision == 1)
                check(client.pullPage(store, limit = 1))
                check(store.notes().single().text == "Walked 10 minutes.")
                check(!client.pullPage(store, limit = 1))
                check(store.notes().single().text == "Walked 15 minutes.")
                check(!client.pullPage(store, limit = 1))
                check(store.notes().single().revision == 3)
            }
        }
    }

    private fun verifyDeletedCatchUp(phase: String) {
        val client = FixtureSyncClient(checkNotNull(FixtureConnection.load(context)))
        val before = store.cursor()
        val pending = checkNotNull(store.nextRequest())
        check(pending.baseRevision == 3 && pending.text == "Walked 10 minutes.")
        val snapshot = phase == "delete-snapshot"
        check(client.pullPage(store, limit = 1) == snapshot)
        check(store.cursor() != before)
        check(store.nextRequest() == pending)
        check(store.notes().none { it.id == pending.noteId })
        val conflict = store.deletedRecoveries().single()
        check(conflict.accepted?.text == "Walked 15 minutes." && conflict.incomingText == "Walked 20 minutes.")
        if (snapshot) {
            val note = store.notes().single()
            check(note.revision == 1 && note.text == "Walked 5 minutes.")
        } else {
            check(store.notes().isEmpty())
        }
    }

    private fun awaitCondition(description: String, ready: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 15_000
        do {
            if (ready()) return
            SystemClock.sleep(100)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Missing fixture state $description")
    }

    private fun edit(button: String, text: String) {
        click(button)
        val field = awaitNode("note editor") { it.isEditable }
        val input = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        check(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, input)) { "Could not edit fixture note" }
        click("Done")
        node(text)
    }

    private fun reopen(text: String) {
        click(text)
        awaitNode("saved editor text") { it.isEditable && it.text?.toString() == text }
        click("Done")
    }

    private fun copy(button: String, expected: String) {
        click(button)
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        val deadline = SystemClock.uptimeMillis() + 10_000
        do {
            if (clipboard.primaryClip?.getItemAt(0)?.text?.toString() == expected) return
            SystemClock.sleep(100)
        } while (SystemClock.uptimeMillis() < deadline)
        error("The clipboard did not receive the selected full fixture version")
    }

    private fun click(label: String) {
        // A visible label can become disabled when background sync starts.
        // Keep polling until the matching control accepts the click.
        awaitNode("clickable $label") { node ->
            if (node.text?.toString() != label || !node.isEnabled) return@awaitNode false
            var clickable: AccessibilityNodeInfo? = node
            while (clickable != null && !clickable.isClickable) clickable = clickable.parent
            clickable?.let { it.isEnabled && it.performAction(AccessibilityNodeInfo.ACTION_CLICK) } == true
        }
    }

    private fun node(text: String) = awaitNode(text) { it.text?.toString() == text }

    private fun isVisible(label: String): Boolean =
        sequenceOf(automation.rootInActiveWindow).plus(automation.windows.asSequence().map { it.root })
            .any { findInFixture(it) { node -> node.text?.toString() == label } != null }

    private fun awaitNode(description: String, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        val deadline = SystemClock.uptimeMillis() + 90_000
        var foregroundPackage: CharSequence?
        do {
            val active = automation.rootInActiveWindow
            foregroundPackage = active?.packageName
            findInFixture(active, matches)?.let { return it }
            for (window in automation.windows) {
                findInFixture(window.root, matches)?.let { return it }
            }
            SystemClock.sleep(250)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Missing fixture UI $description (foreground package ${foregroundPackage ?: "unknown"})")
    }

    private fun findInFixture(root: AccessibilityNodeInfo?, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? =
        root?.takeIf { it.packageName?.toString() == context.packageName && it.refresh() }?.let { find(it, matches) }

    private fun find(node: AccessibilityNodeInfo, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && matches(node)) return node
        for (index in 0 until node.childCount) {
            node.getChild(index)?.let { find(it, matches)?.let { found -> return found } }
        }
        return null
    }
}

internal fun trustFixtureCertificate(pem: ByteArray) {
    val cert = CertificateFactory.getInstance("X.509").generateCertificate(pem.inputStream())
    val keystore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
        load(null, null)
        setCertificateEntry("local-fixture", cert)
    }
    val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keystore) }
    val ssl = SSLContext.getInstance("TLS").apply { init(null, managers.trustManagers, null) }
    HttpsURLConnection.setDefaultSSLSocketFactory(ssl.socketFactory)
}
