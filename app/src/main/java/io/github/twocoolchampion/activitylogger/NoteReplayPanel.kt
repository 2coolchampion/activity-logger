package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun NoteReplayPanel(changes: List<NoteChange>, zone: ZoneId) {
    val date =
        remember(zone) { DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withZone(zone) }
    val time = remember(zone) { DateTimeFormatter.ofPattern("HH:mm:ss.SSS").withZone(zone) }
    val replay = remember(changes) { NoteReplay(changes) }
    var position by remember(replay) { mutableLongStateOf(0) }
    var frame by remember(replay) { mutableStateOf(runCatching { replay.seek(0) }.getOrNull()) }
    var playing by remember(replay) { mutableStateOf(false) }
    fun seek(target: Long) {
        position = target.coerceIn(0, replay.durationMillis)
        frame = runCatching { replay.seek(position) }.getOrNull()
        if (frame == null || position == replay.durationMillis) playing = false
    }

    LaunchedEffect(playing, replay) {
        if (!playing) return@LaunchedEffect
        val origin = position
        val start = withFrameMillis { it }
        while (playing) {
            val next = (origin + withFrameMillis { it } - start).coerceAtMost(replay.durationMillis)
            if (next >= (replay.nextPosition ?: Long.MAX_VALUE) || next == replay.durationMillis) {
                seek(next)
            } else {
                position = next
            }
        }
    }

    val shown = frame
    if (shown == null) {
        Text(
            "This edit history could not be replayed.",
            Modifier.padding(16.dp),
            color = MaterialTheme.colorScheme.error,
        )
        return
    }
    Column(Modifier.padding(horizontal = 16.dp)) {
        val change = shown.change
        Text(
            when (change?.kind) {
                "baseline" -> "Earlier version · last saved"
                null -> "Before the first recorded edit"
                else -> "Edit ${change.sequence} of ${changes.size}"
            },
            style = MaterialTheme.typography.titleSmall,
        )
        if (change != null) {
            change.authorBadge()?.let { badge ->
                Text(
                    badge,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            val instant = Instant.ofEpochMilli(change.atMillis)
            Text(
                "${date.format(instant)} · ${time.format(instant)}",
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (replay.durationMillis > 0) {
            Slider(
                value = position.toFloat(),
                onValueChange = {
                    playing = false
                    seek(it.toLong())
                },
                valueRange = 0f..replay.durationMillis.toFloat(),
            )
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    enabled = position > 0,
                    onClick = {
                        playing = false
                        seek(replay.previousPosition)
                    },
                ) {
                    Text("Previous")
                }
                Button(
                    onClick = {
                        if (playing) playing = false
                        else {
                            if (position == replay.durationMillis) seek(0)
                            playing = true
                        }
                    }
                ) {
                    Text(if (playing) "Pause" else "Play")
                }
                TextButton(
                    enabled = replay.nextPosition != null,
                    onClick = {
                        playing = false
                        replay.nextPosition?.let(::seek)
                    },
                ) {
                    Text("Next")
                }
            }
            Text(
                "Long pauses are shortened during playback.",
                style = MaterialTheme.typography.bodySmall,
            )
        }
        val addedStyle =
            SpanStyle(
                color = MaterialTheme.colorScheme.onPrimaryContainer,
                background = MaterialTheme.colorScheme.primaryContainer,
            )
        val removedStyle =
            SpanStyle(
                color = MaterialTheme.colorScheme.error,
                textDecoration = TextDecoration.LineThrough,
            )
        val text =
            remember(shown, addedStyle, removedStyle) {
                buildAnnotatedString {
                    if (change == null || change.kind == "baseline") append(shown.text)
                    else {
                        val end = change.offset + change.inserted.length
                        append(shown.text, 0, change.offset)
                        withStyle(removedStyle) {
                            append(visibleWhitespace(change.removed, removed = true))
                        }
                        withStyle(addedStyle) {
                            append(visibleWhitespace(change.inserted, removed = false))
                        }
                        append(shown.text, end, shown.text.length)
                    }
                }
            }
        val scroll = rememberScrollState()
        var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
        LaunchedEffect(layout, change?.sequence) {
            val measured = layout ?: return@LaunchedEffect
            if (change == null || measured.layoutInput.text != text || scroll.viewportSize <= 0)
                return@LaunchedEffect
            val line = measured.getLineForOffset(change.offset)
            val top = measured.getLineTop(line).toInt()
            val bottom = measured.getLineBottom(line).toInt()
            if (top < scroll.value || bottom > scroll.value + scroll.viewportSize) {
                scroll.scrollTo((top - scroll.viewportSize / 3).coerceIn(0, scroll.maxValue))
            }
        }
        if (text.isEmpty()) Text("Empty note", Modifier.padding(vertical = 16.dp))
        else
            Text(
                text,
                Modifier.verticalScroll(scroll).padding(bottom = 16.dp),
                onTextLayout = { layout = it },
            )
    }
}

private fun visibleWhitespace(text: String, removed: Boolean): String = buildString {
    for (character in text) when (character) {
        '\n' -> append(if (removed) "↵" else "↵\n")
        '\r' -> append("␍")
        '\t' -> append(if (removed) "⇥" else "⇥\t")
        ' ' -> append("·")
        else -> append(character)
    }
}
