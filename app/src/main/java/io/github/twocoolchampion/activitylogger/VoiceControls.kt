package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay

@Composable
internal fun RecordingPanel(
    id: String,
    running: RecordingStatus.Recording?,
    paused: RecordingStatus.Paused?,
    playback: VoicePlayback,
    playing: PlaybackStatus?,
    onPause: (String, Boolean) -> Unit,
    onPreview: (String) -> Unit,
    onStop: (String) -> Unit,
) {
    var elapsed by remember(id, running, paused) {
        mutableLongStateOf(paused?.elapsedMillis ?: (running?.previousMillis ?: 0L))
    }
    val levels by RecordingService.amplitudes.collectAsStateWithLifecycle()
    LaunchedEffect(running) {
        if (running != null) {
            while (true) {
                elapsed = running.previousMillis + (SystemClock.elapsedRealtime() - running.startedAtElapsed).coerceAtLeast(0)
                delay(200)
            }
        }
    }
    Column(
        Modifier.fillMaxSize().padding(top = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(
            if (paused == null) "Recording" else "Paused",
            style = MaterialTheme.typography.titleMedium,
        )
        Text(durationLabel(elapsed), style = MaterialTheme.typography.headlineLarge)
        val accent = MaterialTheme.colorScheme.primary
        val axis = MaterialTheme.colorScheme.outlineVariant
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (paused?.previewReady == true) {
                TextButton(onClick = { onPreview(id) }) {
                    Text(if (playing?.playing == true) "Pause preview" else "Play preview")
                }
            }
            Canvas(Modifier.weight(1f).height(120.dp).semantics { contentDescription = "Microphone level waveform" }) {
                val center = size.height / 2
                drawLine(axis, Offset(0f, center), Offset(size.width, center), strokeWidth = 1.dp.toPx())
                val step = size.width / 84
                levels.forEachIndexed { index, level ->
                    val x = size.width - (levels.size - index - 0.5f) * step
                    val height = (level.coerceIn(0f, 1f) * center * 0.92f).coerceAtLeast(1.dp.toPx())
                    drawLine(accent, Offset(x, center - height), Offset(x, center + height), 2.dp.toPx())
                }
            }
        }
        if (playing != null) PlaybackTimeline(playing, playback)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { onPause(id, paused != null) }) {
                Text(if (paused == null) "Pause" else "Resume")
            }
            Button(onClick = { onStop(id) }) { Text("Stop & Save") }
        }
    }
}

@Composable
internal fun PlaybackTimeline(state: PlaybackStatus, controls: VoicePlayback) {
    var scrub by remember(state.id) { mutableStateOf<Float?>(null) }
    var options by rememberSaveable(state.id) { mutableStateOf(false) }
    val length = state.durationMillis
    Column {
        if (length > 0) {
            Slider(
                value = scrub ?: (state.positionMillis.toFloat() / length).coerceIn(0f, 1f),
                onValueChange = { scrub = it },
                onValueChangeFinished = {
                    scrub?.let { controls.seek((it * length).toLong()) }
                    scrub = null
                },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Playback position" },
            )
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            val position = scrub?.let { (it * length).toLong() } ?: state.positionMillis
            Text("${durationLabel(position)} / ${durationLabel(length)}", Modifier.weight(1f))
            TextButton(
                onClick = { controls.skip(-5_000) }, enabled = length > 0,
                modifier = Modifier.semantics { contentDescription = "Skip back 5 seconds" },
            ) { Text("−5s") }
            TextButton(
                onClick = { controls.skip(5_000) }, enabled = length > 0,
                modifier = Modifier.semantics { contentDescription = "Skip forward 5 seconds" },
            ) { Text("+5s") }
            TextButton(
                onClick = { options = !options },
                modifier = Modifier.semantics {
                    contentDescription = if (options) "Hide playback options" else "Show playback options"
                },
            ) { Text(if (options) "⌃" else "⌄") }
        }
        if (options) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(state.loop, onClick = { controls.loop(!state.loop) }, label = { Text("Loop") })
                FilterChip(state.skipSilence, onClick = { controls.skipSilence(!state.skipSilence) }, label = { Text("Skip silence") })
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Speed", Modifier.weight(1f))
                for (rate in listOf(0.75f, 1f, 1.5f, 2f)) {
                    TextButton(onClick = { controls.speed(rate) }) {
                        Text(if (rate == state.speed) "• ${rate}×" else "${rate}×")
                    }
                }
            }
        }
    }
}
