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

    fun run(phase: String) {
        val cert = Base64.decode(args.getString("fixture_cert"), Base64.DEFAULT)
        trustFixtureCertificate(cert)
        if (phase == "configure") {
            SQLiteDatabase.deleteDatabase(File(context.noBackupFilesDir, "synthetic-sync.db"))
            SQLiteDatabase.deleteDatabase(File(context.noBackupFilesDir, "fixture-probe-pages.db"))
            val connection = checkNotNull(FixtureConnection.parse(
                args.getString("fixture_origin").orEmpty(), args.getString("fixture_key").orEmpty(),
            ))
            FixtureSyncClient(connection).checkConnection()
            connection.save(context)
            app.fixtureSyncStore.pause(true)
            return
        }
        if (phase.startsWith("page-")) {
            verifyPage(phase)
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
                    node("Next accepted reply will be dropped.")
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

    private fun trustFixtureCertificate(pem: ByteArray) {
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(pem.inputStream())
        val keystore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setCertificateEntry("local-fixture", cert)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keystore) }
        val ssl = SSLContext.getInstance("TLS").apply { init(null, managers.trustManagers, null) }
        HttpsURLConnection.setDefaultSSLSocketFactory(ssl.socketFactory)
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
        val target = awaitNode(label) { it.text?.toString() == label && it.isEnabled }
        var clickable: AccessibilityNodeInfo? = target
        while (clickable != null && !clickable.isClickable) clickable = clickable.parent
        check(clickable?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) { "Could not click $label" }
    }

    private fun node(text: String) = awaitNode(text) { it.text?.toString() == text }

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
