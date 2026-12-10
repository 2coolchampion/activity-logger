package io.github.twocoolchampion.activitylogger

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun CaptureTools(onNote: (String?) -> Unit) {
    val context = LocalContext.current
    val store = remember(context) { NoteStarterStore(context) }
    var starters by remember(store) { mutableStateOf(store.load()) }
    var editing by rememberSaveable { mutableStateOf(false) }

    Column(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Quick note starters",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { editing = true }) { Text("Customize") }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            starters.forEach { starter ->
                OutlinedButton(onClick = { onNote(starter.text) }, modifier = Modifier.weight(1f)) {
                    Text(starter.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }

    if (editing) {
        EditNoteStarters(
            first = starters[0],
            second = starters[1],
            onCancel = { editing = false },
            onSave = { updated ->
                store.save(updated)
                starters = updated
                editing = false
            },
        )
    }
}

@Composable
private fun EditNoteStarters(
    first: NoteStarter,
    second: NoteStarter,
    onCancel: () -> Unit,
    onSave: (List<NoteStarter>) -> Unit,
) {
    var firstName by rememberSaveable { mutableStateOf(first.name) }
    var firstText by rememberSaveable { mutableStateOf(first.text) }
    var secondName by rememberSaveable { mutableStateOf(second.name) }
    var secondText by rememberSaveable { mutableStateOf(second.text) }
    val canSave =
        firstName.isNotBlank() &&
            firstText.isNotBlank() &&
            secondName.isNotBlank() &&
            secondText.isNotBlank()
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text("Customize note starters") },
        text = {
            Column(
                modifier = Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("First starter", style = MaterialTheme.typography.titleSmall)
                StarterFields(firstName, { firstName = it }, firstText, { firstText = it })
                Text(
                    "Second starter",
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.padding(top = 8.dp),
                )
                StarterFields(secondName, { secondName = it }, secondText, { secondText = it })
            }
        },
        confirmButton = {
            TextButton(
                enabled = canSave,
                onClick = {
                    onSave(
                        listOf(
                            NoteStarter(firstName.trim(), firstText),
                            NoteStarter(secondName.trim(), secondText),
                        )
                    )
                },
            ) {
                Text("Save")
            }
        },
        dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
    )
}

@Composable
private fun StarterFields(
    name: String,
    onNameChange: (String) -> Unit,
    text: String,
    onTextChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = name,
        onValueChange = { onNameChange(it.take(24)) },
        modifier = Modifier.fillMaxWidth(),
        label = { Text("Button name") },
        singleLine = true,
    )
    OutlinedTextField(
        value = text,
        onValueChange = { onTextChange(it.take(512)) },
        modifier = Modifier.fillMaxWidth(),
        label = { Text("Starting text") },
        minLines = 2,
        maxLines = 5,
    )
}

internal data class NoteStarter(val name: String, val text: String)

internal class NoteStarterStore(context: Context) {
    private val preferences = context.getSharedPreferences("capture_starters", Context.MODE_PRIVATE)

    fun load(): List<NoteStarter> =
        defaults.mapIndexed { index, starter ->
            NoteStarter(
                name = preferences.getString("name_$index", null) ?: starter.name,
                text = preferences.getString("text_$index", null) ?: starter.text,
            )
        }

    fun save(starters: List<NoteStarter>) {
        val editor = preferences.edit()
        starters.forEachIndexed { index, starter ->
            editor.putString("name_$index", starter.name).putString("text_$index", starter.text)
        }
        editor.apply()
    }

    private companion object {
        val defaults =
            listOf(
                NoteStarter("Observation", "Observation:\n\nContext:\n"),
                NoteStarter("Follow-up", "Next step:\n\nFollow up:\n"),
            )
    }
}
