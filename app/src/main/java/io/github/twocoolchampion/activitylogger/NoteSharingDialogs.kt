package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun ShareNotesDialog(
    ids: Set<String>,
    history: VoiceHistory,
    sharing: NoteSharing,
    onDismiss: () -> Unit,
    onShared: (Int) -> Unit,
) {
    var notes by remember { mutableStateOf<List<TextLog>?>(null) }
    var code by remember { mutableStateOf(sharing.ownerCode) }
    var working by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(ids) {
        error = sharingError {
            notes =
                withContext(Dispatchers.IO) {
                    ids.mapNotNull { history.getNote(it) }
                        .filter { it.trashedAtMillis == null && !it.draft && it.text.isNotBlank() }
                }
        }
    }
    val selected = notes.orEmpty()
    AlertDialog(
        onDismissRequest = { if (!working) onDismiss() },
        title = { Text("Share with agents") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    notes == null && error == null -> Text("Reading selected notes…")
                    notes != null && selected.isEmpty() ->
                        Text("Select a finished text note with content to share.")
                    selected.isNotEmpty() -> {
                        Text(
                            "Publish the current text of ${selected.size} ${if (selected.size == 1) "note" else "notes"}. Share again to publish later edits."
                        )
                        Text(
                            "Use Shared notes in the menu to stop sharing.",
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (selected.size < ids.size)
                            Text("Finish drafts and add text before sharing them.")
                        LazyColumn(
                            Modifier.heightIn(max = 144.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            items(selected, key = { it.id }) { note ->
                                Text(
                                    note.text.take(160),
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                        if (sharing.ownerCode.isEmpty() || error != null)
                            OwnerCodeField(code, !working) { code = it }
                    }
                }
                error?.let { SharingError(it) }
                if (working) Text("Sharing…")
            }
        },
        confirmButton = {
            TextButton(
                enabled =
                    !working && selected.isNotEmpty() && ownerCodePattern.matches(code.trim()),
                onClick = {
                    working = true
                    scope.launch {
                        error = sharingError { sharing.share(selected, code.trim()) }
                        working = false
                        if (error == null) onShared(selected.size)
                    }
                },
            ) {
                Text("Share")
            }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = !working) { Text("Cancel") } },
    )
}

@Composable
internal fun SharedNotesDialog(sharing: NoteSharing, onDismiss: () -> Unit) {
    var code by remember { mutableStateOf(sharing.ownerCode) }
    var notes by remember { mutableStateOf<List<PublishedNote>>(emptyList()) }
    var next by remember { mutableStateOf<String?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun load(after: String? = null) {
        working = true
        error = sharingError {
            val page = sharing.list(code.trim(), after)
            notes = if (after == null) page.notes else notes + page.notes
            next = page.next
            loaded = true
        }
        working = false
    }
    LaunchedEffect(Unit) { if (ownerCodePattern.matches(code)) load() }
    AlertDialog(
        onDismissRequest = { if (!working) onDismiss() },
        title = { Text("Shared notes") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Stop sharing to remove a note from agent access.")
                if (!loaded || sharing.ownerCode.isEmpty()) {
                    OwnerCodeField(code, !working) { code = it }
                    TextButton(
                        enabled = !working && ownerCodePattern.matches(code.trim()),
                        onClick = { scope.launch { load() } },
                    ) {
                        Text("Show shared notes")
                    }
                }
                if (loaded && notes.isEmpty()) Text("No shared notes.")
                if (notes.isNotEmpty())
                    LazyColumn(Modifier.heightIn(max = 288.dp)) {
                        items(notes, key = { it.id }) { note ->
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        note.preview,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        feedDateFormat.format(
                                            Instant.ofEpochMilli(note.createdAtMillis)
                                                .atZone(ZoneId.systemDefault())
                                        ),
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                }
                                TextButton(
                                    enabled = !working && sharing.ownerCode.isNotEmpty(),
                                    onClick = {
                                        working = true
                                        scope.launch {
                                            error = sharingError {
                                                sharing.remove(note.id, code.trim())
                                                notes = notes.filterNot { it.id == note.id }
                                            }
                                            working = false
                                        }
                                    },
                                ) {
                                    Text("Stop sharing")
                                }
                            }
                        }
                    }
                next?.let { after ->
                    TextButton(
                        enabled = !working && sharing.ownerCode.isNotEmpty(),
                        onClick = { scope.launch { load(after) } },
                    ) {
                        Text("Load more")
                    }
                }
                if (working) Text("Working…")
                error?.let { SharingError(it) }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss, enabled = !working) { Text("Done") } },
    )
}

@Composable
private fun OwnerCodeField(code: String, enabled: Boolean, onChange: (String) -> Unit) {
    OutlinedTextField(
        code,
        onChange,
        Modifier.fillMaxWidth(),
        enabled = enabled,
        singleLine = true,
        label = { Text("Owner access code") },
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
    )
}

@Composable
private fun SharingError(message: String) {
    Text(message, color = MaterialTheme.colorScheme.error)
}

private suspend fun sharingError(action: suspend () -> Unit): String? =
    try {
        action()
        null
    } catch (error: CancellationException) {
        throw error
    } catch (error: NoteSharingFailure) {
        error.message
    } catch (_: Exception) {
        "Couldn’t complete note sharing. Try again."
    }
