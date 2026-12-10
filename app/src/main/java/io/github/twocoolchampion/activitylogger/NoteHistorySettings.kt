package io.github.twocoolchampion.activitylogger

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp

internal const val DEFAULT_NOTE_DEBOUNCE_MS = 3_000L
private const val DEBOUNCE_KEY = "pause_ms"
private val pauseOptions =
    listOf(500L, 1_000L, 2_000L, DEFAULT_NOTE_DEBOUNCE_MS, 5_000L, 10_000L, 30_000L)

private fun historyPreferences(context: Context) =
    context.getSharedPreferences("note-history", Context.MODE_PRIVATE)

internal fun noteHistoryDebounceMillis(context: Context): Long =
    historyPreferences(context).getLong(DEBOUNCE_KEY, DEFAULT_NOTE_DEBOUNCE_MS)

private fun pauseLabel(millis: Long): String =
    when (millis) {
        500L -> "Half a second"
        1_000L -> "1 second"
        else -> "${millis / 1_000} seconds"
    }

@Composable
internal fun NoteHistorySettings() {
    val context = LocalContext.current
    var pause by remember { mutableLongStateOf(noteHistoryDebounceMillis(context)) }
    var choosingPause by remember { mutableStateOf(false) }
    var showChangelog by rememberSaveable { mutableStateOf(false) }

    Column {
        Text(
            "Start a new writing burst after a pause of",
            style = MaterialTheme.typography.bodyMedium,
        )
        Box(Modifier.padding(vertical = 8.dp)) {
            OutlinedButton(onClick = { choosingPause = true }) { Text(pauseLabel(pause)) }
            DropdownMenu(expanded = choosingPause, onDismissRequest = { choosingPause = false }) {
                for (option in pauseOptions) {
                    DropdownMenuItem(
                        text = { Text(pauseLabel(option)) },
                        trailingIcon = { RadioButton(selected = pause == option, onClick = null) },
                        onClick = {
                            historyPreferences(context).edit().putLong(DEBOUNCE_KEY, option).apply()
                            pause = option
                            choosingPause = false
                        },
                    )
                }
            }
        }
        Text(
            "Each text change keeps its own time. The interval groups future changes in the history view.",
            style = MaterialTheme.typography.bodySmall,
        )
        TextButton(onClick = { showChangelog = true }) { Text("Database changelog") }
    }

    if (showChangelog) DatabaseChangelog(onClose = { showChangelog = false })
}

@Composable
private fun DatabaseChangelog(onClose: () -> Unit) {
    val context = LocalContext.current
    val sections =
        remember(context) {
            context.assets
                .open("database-changelog.md")
                .bufferedReader(Charsets.UTF_8)
                .use { it.readText() }
                .trim()
                .split("\n\n")
        }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Database changelog") },
        text = {
            SelectionContainer {
                Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                    for (section in sections) {
                        val heading = section.startsWith("## ")
                        Text(
                            text = section.removePrefix("## "),
                            style =
                                if (heading) MaterialTheme.typography.titleMedium
                                else MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(bottom = 10.dp),
                        )
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Close") } },
    )
}
