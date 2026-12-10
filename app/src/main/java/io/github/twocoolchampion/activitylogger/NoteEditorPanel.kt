package io.github.twocoolchampion.activitylogger

import android.view.inputmethod.InputMethodManager
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.CancellationException

@Composable
internal fun JournalBackButton(enabled: Boolean = true, onClick: () -> Unit) {
    IconButton(onClick = onClick, enabled = enabled) {
        Icon(painterResource(R.drawable.ic_journal_back), contentDescription = "Back")
    }
}

@Composable
internal fun NoteEditorPanel(
    editor: NoteEditor,
    saving: Boolean,
    notice: ScreenNotice?,
    onChange: (NoteEditor, String, String, Int?, Int?) -> Unit,
    onDone: () -> Unit,
    loadHistory: suspend (String) -> List<NoteChange>,
    plainTextOnly: Boolean = false,
    onBack: () -> Unit = onDone,
) =
    key(editor.id) {
        var field by remember { mutableStateOf<NativeNoteField?>(null) }
        var selectedStyles by remember { mutableStateOf(emptySet<NoteStyle>()) }
        var showHistory by rememberSaveable { mutableStateOf(false) }
        var showHeadings by remember { mutableStateOf(false) }
        var sizeWarning by remember { mutableStateOf(false) }
        val notifyChange by rememberUpdatedState(onChange)
        val foreground = MaterialTheme.colorScheme.onSurface.toArgb()
        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                JournalBackButton(enabled = !saving, onClick = onBack)
                if (plainTextOnly) {
                    Spacer(Modifier.weight(1f))
                } else {
                    Box {
                        val heading =
                            when {
                                NoteStyle.H1 in selectedStyles -> "H1"
                                NoteStyle.H2 in selectedStyles -> "H2"
                                else -> "Normal"
                            }
                        TextButton(
                            enabled = !saving,
                            onClick = { showHeadings = true },
                            modifier =
                                Modifier.semantics {
                                    contentDescription = "Paragraph style, $heading"
                                },
                        ) {
                            Text(heading)
                        }
                        DropdownMenu(
                            expanded = showHeadings,
                            onDismissRequest = { showHeadings = false },
                        ) {
                            listOf(null, NoteStyle.H1, NoteStyle.H2).forEach { style ->
                                DropdownMenuItem(
                                    text = { Text(style?.label ?: "Normal") },
                                    onClick = {
                                        field?.applyStyle(style)
                                        showHeadings = false
                                    },
                                )
                            }
                        }
                    }
                    val inlineStyles =
                        listOf(
                            NoteStyle.BOLD to "B",
                            NoteStyle.ITALIC to "I",
                            NoteStyle.UNDERLINE to "U",
                            NoteStyle.STRIKE to "S",
                        )
                    inlineStyles.forEach { (style, label) ->
                        val active = style in selectedStyles
                        Box(
                            Modifier.weight(1f, fill = false)
                                .widthIn(max = 48.dp)
                                .fillMaxWidth()
                                .height(48.dp)
                                .clickable(enabled = !saving, role = Role.Button) {
                                    field?.applyStyle(style)
                                }
                                .semantics {
                                    contentDescription = style.label
                                    selected = active
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Surface(
                                shape = MaterialTheme.shapes.small,
                                color =
                                    if (active) MaterialTheme.colorScheme.secondaryContainer
                                    else MaterialTheme.colorScheme.surface,
                            ) {
                                Text(
                                    label,
                                    Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                    fontWeight =
                                        if (style == NoteStyle.BOLD) FontWeight.Bold else null,
                                    fontStyle =
                                        if (style == NoteStyle.ITALIC) FontStyle.Italic else null,
                                    textDecoration =
                                        when (style) {
                                            NoteStyle.UNDERLINE -> TextDecoration.Underline
                                            NoteStyle.STRIKE -> TextDecoration.LineThrough
                                            else -> null
                                        },
                                )
                            }
                        }
                    }
                    Spacer(Modifier.weight(.15f))
                    IconButton(onClick = { showHistory = true }, enabled = !saving) {
                        Icon(
                            painterResource(R.drawable.ic_note_history),
                            contentDescription = "Note history",
                        )
                    }
                }
                TextButton(onClick = onDone, enabled = !saving) { Text("Done") }
            }
            if (notice != null || sizeWarning) {
                Text(
                    notice?.message ?: "This note has reached its 512 KB size limit.",
                    modifier = Modifier.padding(horizontal = 10.dp),
                    color = MaterialTheme.colorScheme.error,
                )
            }
            noteAuthorBadge(editor.createdByLabel, editor.createdByClient)?.let { badge ->
                Text(
                    badge,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            AndroidView(
                factory = { context ->
                    NativeNoteField(context).apply {
                        onStyleSelection = { selectedStyles = it }
                        onLimitReached = { sizeWarning = true }
                        bindDocument(editor.text, editor.formatJson)
                        field = this
                        requestFocus()
                        post {
                            if (isAttachedToWindow && hasFocus()) {
                                context
                                    .getSystemService(InputMethodManager::class.java)
                                    .showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)
                            }
                        }
                    }
                },
                update = {
                    it.isEnabled = !saving
                    if (it.currentTextColor != foreground) it.setTextColor(foreground)
                    it.bindDocument(editor.text, editor.formatJson)
                    it.onDocumentChange = { words, format, start, count ->
                        sizeWarning = false
                        notifyChange(editor, words, format, start, count)
                    }
                },
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        }
        if (showHistory) HistoryDialog(editor, loadHistory) { showHistory = false }
    }

@Composable
private fun HistoryDialog(
    editor: NoteEditor,
    loadHistory: suspend (String) -> List<NoteChange>,
    onBack: () -> Unit,
) {
    var changes by remember { mutableStateOf<List<NoteChange>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    var expanded by rememberSaveable { mutableStateOf<Int?>(null) }
    var showReplay by rememberSaveable { mutableStateOf(false) }
    fun back() {
        if (showReplay) showReplay = false else onBack()
    }
    LaunchedEffect(editor.id, attempt) {
        failed = false
        try {
            changes = loadHistory(editor.id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            failed = true
        }
    }
    val zone = remember { ZoneId.systemDefault() }
    val date = remember { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).withZone(zone) }
    val time = remember { DateTimeFormatter.ofLocalizedTime(FormatStyle.MEDIUM).withZone(zone) }
    val groups =
        remember(changes) { changes.orEmpty().groupBy { it.groupId }.values.toList().asReversed() }
    Dialog(
        onDismissRequest = ::back,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(Modifier.fillMaxSize()) {
            Column {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    JournalBackButton(onClick = ::back)
                    Text(
                        if (showReplay) "Replay note" else "Note history",
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.titleLarge,
                    )
                    if (!showReplay && !changes.isNullOrEmpty()) {
                        TextButton(onClick = { showReplay = true }) { Text("Replay") }
                    }
                }
                Text(
                    "Started ${date.format(Instant.ofEpochMilli(editor.startedAtMillis))}",
                    Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    style = MaterialTheme.typography.bodySmall,
                )
                noteAuthorBadge(editor.createdByLabel, editor.createdByClient)?.let { badge ->
                    Text(
                        badge,
                        Modifier.padding(horizontal = 16.dp, vertical = 2.dp),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
                when {
                    failed ->
                        TextButton(onClick = { attempt++ }) { Text("Couldn’t load history. Retry") }
                    changes == null -> LinearProgressIndicator(Modifier.fillMaxWidth())
                    groups.isEmpty() -> Text("No content changes yet.", Modifier.padding(16.dp))
                    showReplay -> NoteReplayPanel(checkNotNull(changes), zone)
                    else ->
                        LazyColumn(
                            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)
                        ) {
                            groups.forEach { group ->
                                val first = group.first()
                                val last = group.last()
                                val open = expanded == first.groupId
                                item(key = "group-${first.groupId}") {
                                    Column(
                                        Modifier.fillMaxWidth()
                                            .clickable {
                                                expanded = if (open) null else first.groupId
                                            }
                                            .padding(vertical = 10.dp)
                                    ) {
                                        val authorBadge = first.authorBadge()
                                        val title =
                                            when {
                                                authorBadge != null -> authorBadge
                                                first.kind == "baseline" ->
                                                    "Earlier version · last saved"
                                                first.kind == "delete" -> "Deleted"
                                                first.kind == "replace" -> "Replaced"
                                                else -> "Added"
                                            }
                                        Text(
                                            title,
                                            style = MaterialTheme.typography.titleSmall,
                                            color =
                                                if (authorBadge != null)
                                                    MaterialTheme.colorScheme.primary
                                                else MaterialTheme.colorScheme.onSurface,
                                        )
                                        val start =
                                            date.format(Instant.ofEpochMilli(first.atMillis))
                                        val finish =
                                            time.format(Instant.ofEpochMilli(last.atMillis))
                                        Text(
                                            if (first.atMillis == last.atMillis) start
                                            else "$start – $finish",
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                        if (!open) {
                                            Text(
                                                groupPreview(group),
                                                maxLines = 3,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        if (group.size > 1) {
                                            Text(
                                                "${group.size} changes",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.primary,
                                            )
                                        }
                                    }
                                }
                                if (open)
                                    items(group, key = { "change-${it.sequence}" }) { change ->
                                        Column(Modifier.padding(start = 12.dp, bottom = 8.dp)) {
                                            if (group.size > 1)
                                                Text(
                                                    time.format(
                                                        Instant.ofEpochMilli(change.atMillis)
                                                    ),
                                                    style = MaterialTheme.typography.labelSmall,
                                                )
                                            if (change.removed.isNotEmpty())
                                                Text(
                                                    "− ${change.removed}",
                                                    textDecoration = TextDecoration.LineThrough,
                                                )
                                            if (change.inserted.isNotEmpty())
                                                Text(
                                                    if (change.kind == "baseline") change.inserted
                                                    else "+ ${change.inserted}"
                                                )
                                        }
                                    }
                                item { HorizontalDivider() }
                            }
                        }
                }
            }
        }
    }
}

/**
 * Show contiguous typing and backspacing in reading order. Other edits can be inspected
 * individually.
 */
private fun groupPreview(group: List<NoteChange>): String {
    val first = group.first()
    if (first.kind == "baseline") return first.inserted.take(240)
    if (first.kind == "replace")
        return "− ${first.removed.take(100)}  + ${first.inserted.take(100)}"
    val result = StringBuilder()
    var cursor = first.offset
    var previousStart = first.offset
    for (change in group) {
        if (result.length >= 240) break
        if (change.kind == "delete") {
            if (change !== first && change.offset + change.removed.length == previousStart) {
                result.insert(0, change.removed.takeLast(240))
            } else {
                if (change.offset != previousStart) result.append(" … ")
                result.append(change.removed.take(240))
            }
            previousStart = change.offset
        } else {
            if (change.offset != cursor) result.append(" … ")
            result.append(change.inserted.take(240))
            cursor = change.offset + change.inserted.length
        }
    }
    return result.take(240).toString()
}
