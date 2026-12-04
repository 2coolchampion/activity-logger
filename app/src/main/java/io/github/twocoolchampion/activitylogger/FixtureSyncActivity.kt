package io.github.twocoolchampion.activitylogger

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class FixtureSyncActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.ENABLE_FIXTURE_SYNC) {
            finish()
            return
        }
        enableEdgeToEdge()
        val app = application as ActivityLoggerApplication
        setContent { JournalTheme(JournalAppearance.SYSTEM) { FixtureSyncScreen(app, ::finish) } }
    }
}

private data class FixtureEditor(val editor: NoteEditor, val original: FixtureNote?)
private data class FixtureRecovery(val versions: List<FixtureConflict>, val deleted: Boolean)
private data class FixtureSnapshot(
    val notes: List<FixtureNote> = emptyList(),
    val deletedRecoveries: List<FixtureConflict> = emptyList(),
    val paused: Boolean = false,
    val dropped: Boolean = false,
    val armed: Boolean = false,
    val rejectedSyncVersion: Int? = null,
)

@Composable
private fun FixtureSyncScreen(app: ActivityLoggerApplication, exit: () -> Unit) {
    val context = LocalContext.current
    var connection by remember { mutableStateOf<FixtureConnection?>(null) }
    var connectionLoaded by remember { mutableStateOf(false) }
    val activeConnection = connection
    val store = remember(activeConnection) { app.fixtureSyncStore(activeConnection) }
    var snapshot by remember(store) { mutableStateOf<FixtureSnapshot?>(null) }
    val blockedByInstalledVersion = snapshot?.rejectedSyncVersion == BuildConfig.FIXTURE_SYNC_VERSION
    var editing by remember(store) { mutableStateOf<FixtureEditor?>(null) }
    var recovery by remember(store) { mutableStateOf<FixtureRecovery?>(null) }
    var configuring by remember { mutableStateOf(false) }
    var syncing by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle

    suspend fun refresh() {
        snapshot = withContext(Dispatchers.IO) {
            FixtureSnapshot(store.notes(), store.deletedRecoveries(), store.paused(), store.replyDropped(), store.armed(),
                store.rejectedSyncVersion())
        }
    }
    suspend fun sync(showFailure: Boolean) {
        val current = activeConnection ?: return
        if (syncing) return
        syncing = true
        try {
            withContext(Dispatchers.IO) { FixtureSyncClient(current).sync(store) }
            notice = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (showFailure) notice = "Couldn’t reach the fixture. The saved note is still on this device."
        } finally {
            syncing = false
        }
        refresh()
    }
    LaunchedEffect(Unit) {
        connection = withContext(Dispatchers.IO) { FixtureConnection.load(context) }
        connectionLoaded = true
    }
    LaunchedEffect(store, connectionLoaded) {
        if (connectionLoaded) refresh()
    }
    LaunchedEffect(activeConnection, snapshot?.paused, blockedByInstalledVersion, editing != null, configuring) {
        if (activeConnection != null && snapshot?.paused == false && !blockedByInstalledVersion && editing == null && !configuring) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    sync(showFailure = false)
                    delay(3_000)
                }
            }
        }
    }
    fun save() {
        val opened = editing ?: return
        if (saving) return
        val editor = opened.editor
        if (editor.text == opened.original?.text || editor.text.isEmpty() && opened.original == null) {
            editing = null
            return
        }
        if (editor.text !in fixtureTexts) {
            notice = "Enter one of the synthetic walk notes exactly, including the period."
            return
        }
        scope.launch {
            saving = true
            try {
                withContext(Dispatchers.IO) { store.save(editor.id, editor.text, opened.original?.revision) }
                refresh()
                editing = null
                notice = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                notice = "Couldn’t save the synthetic note. Try again before closing."
            } finally {
                saving = false
            }
        }
    }

    fun leaveEditor() {
        if (saving) return
        if (editing?.editor?.text in fixtureTexts) save() else {
            editing = null
            notice = null
        }
    }

    BackHandler(enabled = editing != null, onBack = ::leaveEditor)
    Scaffold { insets ->
        val opened = editing
        if (opened != null) {
            Box(Modifier.fillMaxSize().padding(insets).imePadding()) {
                NoteEditorPanel(opened.editor, saving, notice?.let(::ScreenNotice),
                    onChange = { text, _, _, _ ->
                        editing = opened.copy(editor = opened.editor.copy(text = text))
                        notice = null
                    }, onDone = ::save, loadHistory = { emptyList() }, plainTextOnly = true, onBack = ::leaveEditor,
                )
            }
        } else {
            Column(Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    JournalBackButton(onClick = exit)
                    Text("Synthetic sync", style = MaterialTheme.typography.titleLarge)
                }
                Text("Use the fixture Worker and a synthetic walk note.")
                val state = snapshot
                if (state != null) {
                    if (activeConnection != null && blockedByInstalledVersion) {
                        Text("Update required to sync", color = MaterialTheme.colorScheme.error)
                        TextButton(onClick = {
                            try {
                                context.startActivity(Intent(Intent.ACTION_VIEW,
                                    Uri.parse("https://github.com/2coolchampion/activity-logger/releases")))
                            } catch (_: ActivityNotFoundException) {
                                notice = "Open Activity Logger releases in a browser to update."
                            }
                        }) { Text("Update app") }
                    }
                    if (state.notes.isEmpty()) Button(onClick = {
                        notice = null
                        editing = FixtureEditor(NoteEditor.new(), null)
                    }) { Text("Add text note") }
                    state.notes.forEach { note ->
                        TextButton(onClick = {
                            notice = null
                            editing = FixtureEditor(NoteEditor.new(note.text).copy(id = note.id), note)
                        }) { Text(note.text) }
                        if (note.pending) Text("Saved on this device")
                        else if (note.revision != null) Text("Synced · revision ${note.revision}")
                        if (note.review) TextButton(onClick = {
                            scope.launch {
                                recovery = FixtureRecovery(withContext(Dispatchers.IO) { store.conflicts(note.id) }, deleted = false)
                            }
                        }) { Text("Review versions") }
                    }
                    if (state.deletedRecoveries.isNotEmpty()) TextButton(onClick = {
                        recovery = FixtureRecovery(state.deletedRecoveries, deleted = true)
                    }) { Text("Recover deleted edits") }
                    if (state.dropped) Text("Reply dropped after commit. Verify from the second client before retrying.")
                    if (state.armed) Text("Next write reply will be dropped.")
                    if (activeConnection != null) {
                        Row {
                            TextButton(enabled = !syncing, onClick = {
                                scope.launch {
                                    withContext(Dispatchers.IO) { store.pause(!state.paused) }
                                    refresh()
                                }
                            }) { Text(if (state.dropped) "Retry saved write" else if (state.paused) "Resume sync" else "Pause sync") }
                            if (!state.paused) TextButton(enabled = !syncing, onClick = {
                                scope.launch { sync(showFailure = true) }
                            }) { Text("Sync now") }
                        }
                        if (!state.armed && !state.dropped) TextButton(enabled = !syncing, onClick = {
                            scope.launch {
                                withContext(Dispatchers.IO) { store.armDrop() }
                                refresh()
                            }
                        }) { Text("Drop next reply") }
                    }
                }
                if (notice != null) Text(notice.orEmpty(), color = MaterialTheme.colorScheme.error)
                TextButton(enabled = connectionLoaded && !syncing, onClick = { configuring = true }) {
                    Text(if (activeConnection == null) "Connect fixture Worker" else "Configure fixture Worker")
                }
            }
        }
    }
    if (configuring) FixtureConnectionDialog(activeConnection?.origin, onClose = { configuring = false }, onConnect = { candidate ->
        connection = withContext(Dispatchers.IO) {
            FixtureSyncClient(candidate).checkConnection()
            candidate.save(context)
        }
        notice = null
        configuring = false
    })
    recovery?.let { opened ->
        FixtureRecoveryDialog(opened, onClose = { recovery = null }, onSaveAsNew = { text ->
            // Preload the full text in the regular editor. Done explicitly saves it under a new ID.
            recovery = null
            notice = null
            editing = FixtureEditor(NoteEditor.new(text), null)
        })
    }
}

@Composable
private fun FixtureConnectionDialog(origin: String?, onClose: () -> Unit, onConnect: suspend (FixtureConnection) -> Unit) {
    var address by remember { mutableStateOf(origin.orEmpty()) }
    var key by remember { mutableStateOf("") }
    var problem by remember { mutableStateOf<String?>(null) }
    var connecting by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    AlertDialog(
        onDismissRequest = { if (!connecting) onClose() },
        title = { Text("Connect fixture Worker") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(address, { address = it }, label = { Text("Private HTTPS origin") },
                    enabled = !connecting, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                OutlinedTextField(key, { key = it }, label = { Text("Android fixture credential") },
                    enabled = !connecting, singleLine = true, visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                if (problem != null) Text(problem.orEmpty(), color = MaterialTheme.colorScheme.error)
            }
        },
        confirmButton = {
            TextButton(enabled = !connecting, onClick = {
                val candidate = FixtureConnection.parse(address, key)
                if (candidate == null) {
                    problem = "Enter the fixture HTTPS origin and the Android fixture credential."
                } else {
                    connecting = true
                    scope.launch {
                        try {
                            onConnect(candidate)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            problem = "Couldn’t connect to the fixture Worker as Android."
                        } finally {
                            connecting = false
                        }
                    }
                }
            }) { Text("Connect") }
        },
        dismissButton = { TextButton(enabled = !connecting, onClick = onClose) { Text("Cancel") } },
    )
}

@Composable
private fun FixtureRecoveryDialog(recovery: FixtureRecovery, onClose: () -> Unit, onSaveAsNew: (String) -> Unit) {
    val clipboard = LocalContext.current.getSystemService(ClipboardManager::class.java)
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(if (recovery.deleted) "Recover deleted edits" else "Review versions") },
        text = {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                recovery.versions.forEach { conflict ->
                    conflict.accepted?.let { version ->
                        Text("Accepted version · revision ${version.revision}")
                        Text(version.text)
                        TextButton(onClick = {
                            clipboard.setPrimaryClip(ClipData.newPlainText("Accepted version", version.text))
                        }) { Text("Copy accepted version") }
                    }
                    Text("Your offline edit")
                    Text(conflict.incomingText)
                    TextButton(onClick = {
                        clipboard.setPrimaryClip(ClipData.newPlainText("Offline edit", conflict.incomingText))
                    }) { Text("Copy offline edit") }
                    if (recovery.deleted) TextButton(onClick = { onSaveAsNew(conflict.incomingText) }) {
                        Text("Save as new note")
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Close") } },
    )
}
