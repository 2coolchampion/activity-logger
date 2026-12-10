package io.github.twocoolchampion.activitylogger

import android.os.SystemClock
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.io.File
import kotlinx.coroutines.delay

@Composable
internal fun RecordingPanel(
    id: String,
    running: RecordingStatus.Recording?,
    paused: RecordingStatus.Paused?,
    playing: PlaybackStatus?,
    onPause: (String, Boolean) -> Unit,
    onPreview: (String) -> Unit,
    onSeek: (String, Long) -> Unit,
    onStop: (String) -> Unit,
    onDiscard: () -> Unit,
) {
    var elapsed by
        remember(id, running, paused) {
            mutableLongStateOf(paused?.elapsedMillis ?: (running?.previousMillis ?: 0L))
        }
    val levels by RecordingService.amplitudes.collectAsStateWithLifecycle()
    LaunchedEffect(running) {
        if (running != null) {
            while (true) {
                elapsed =
                    running.previousMillis +
                        (SystemClock.elapsedRealtime() - running.startedAtElapsed).coerceAtLeast(0)
                delay(200)
            }
        }
    }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(top = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(
            if (paused == null) "Recording" else "Paused",
            style = MaterialTheme.typography.titleMedium,
        )
        Text(durationLabel(elapsed), style = MaterialTheme.typography.headlineLarge)
        if (paused?.previewReady == true) {
            val length = playing?.durationMillis?.takeIf { it > 0 } ?: paused.elapsedMillis
            Waveform(
                paused.waveform,
                position = playing?.positionMillis ?: 0L,
                length = length,
                onSeek = { onSeek(id, it) },
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PlayPauseButton(playing?.playing == true, "preview", onClick = { onPreview(id) })
                Text("${durationLabel(playing?.positionMillis ?: 0L)} / ${durationLabel(length)}")
            }
        } else {
            Waveform(List((84 - levels.size).coerceAtLeast(0)) { 0f } + levels)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { onPause(id, paused != null) }) {
                Text(if (paused == null) "Pause" else "Resume")
            }
            Button(onClick = { onStop(id) }) { Text("Stop & Save") }
        }
        TextButton(onClick = onDiscard) { Text("Discard recording") }
    }
}

@Composable
internal fun Waveform(
    peaks: List<Float>,
    position: Long = 0,
    length: Long = 0,
    onSeek: ((Long) -> Unit)? = null,
    height: Dp = 132.dp,
    timelineDescription: String = "Recording preview timeline",
) {
    val active = MaterialTheme.colorScheme.primary
    val idle = MaterialTheme.colorScheme.outline
    val axis = MaterialTheme.colorScheme.outlineVariant
    var dragging by remember(length) { mutableStateOf<Float?>(null) }
    val current = dragging ?: if (length > 0) (position.toFloat() / length).coerceIn(0f, 1f) else 1f
    val seekable =
        if (onSeek != null && length > 0) {
            val seek = androidx.compose.runtime.rememberUpdatedState(onSeek)
            Modifier.pointerInput(length) {
                    detectTapGestures { point ->
                        seek.value(
                            (point.x / size.width.coerceAtLeast(1))
                                .coerceIn(0f, 1f)
                                .times(length)
                                .toLong()
                        )
                    }
                }
                .pointerInput(length) {
                    detectHorizontalDragGestures(
                        onDragStart = { point ->
                            dragging = (point.x / size.width.coerceAtLeast(1)).coerceIn(0f, 1f)
                        },
                        onDragCancel = { dragging = null },
                        onDragEnd = {
                            dragging?.let { seek.value((it * length).toLong()) }
                            dragging = null
                        },
                    ) { event, _ ->
                        event.consume()
                        dragging = (event.position.x / size.width.coerceAtLeast(1)).coerceIn(0f, 1f)
                    }
                }
                .semantics {
                    contentDescription = timelineDescription
                    progressBarRangeInfo = ProgressBarRangeInfo(current, 0f..1f)
                    setProgress {
                        seek.value((it.coerceIn(0f, 1f) * length).toLong())
                        true
                    }
                }
        } else Modifier.semantics { contentDescription = "Live microphone level" }
    Canvas(Modifier.fillMaxWidth().height(height).then(seekable)) {
        val center = size.height / 2
        drawLine(axis, Offset(0f, center), Offset(size.width, center), 1.dp.toPx())
        val step = size.width / peaks.size.coerceAtLeast(1)
        peaks.forEachIndexed { index, sample ->
            val x = (index + 0.5f) * step
            val height = (sample.coerceIn(0f, 1f) * center * 0.9f).coerceAtLeast(1.dp.toPx())
            drawLine(
                if (x / size.width <= current) active else idle,
                Offset(x, center - height),
                Offset(x, center + height),
                2.dp.toPx(),
            )
        }
        if (length > 0) {
            val x = current * size.width
            drawLine(active, Offset(x, 0f), Offset(x, size.height), 2.dp.toPx())
        }
    }
}

@Composable
internal fun SavedRecordingWaveform(
    waveforms: VoiceWaveforms,
    file: File,
    sourceDuration: Long,
    position: Long,
    length: Long,
    onSeek: (Long) -> Unit,
    height: Dp = 132.dp,
    timelineDescription: String = "Playback timeline",
) {
    key(file) {
        val peaks by
            produceState(waveforms.cached(file).orEmpty(), waveforms, file, sourceDuration) {
                value = waveforms.load(file, sourceDuration)
            }
        Waveform(peaks, position, length, onSeek, height, timelineDescription)
    }
}

@Composable
internal fun PlayPauseIcon(playing: Boolean, description: String? = null) {
    Icon(
        painterResource(if (playing) R.drawable.ic_pause_audio else R.drawable.ic_play_audio),
        contentDescription = description,
    )
}

@Composable
private fun PlayPauseButton(playing: Boolean, label: String, onClick: () -> Unit) {
    FilledIconButton(onClick = onClick) {
        PlayPauseIcon(playing, "${if (playing) "Pause" else "Play"} $label")
    }
}

@Composable
internal fun DetailedVoicePlayer(
    log: VoiceLog,
    file: File,
    waveforms: VoiceWaveforms,
    playback: VoicePlayback,
    state: PlaybackStatus?,
    notice: ScreenNotice?,
    onToggle: () -> Unit,
    onBack: () -> Unit,
) {
    Scaffold { insets ->
        Column(
            Modifier.fillMaxSize()
                .padding(insets)
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                JournalBackButton(onClick = onBack)
                Text("Voice recording", style = MaterialTheme.typography.headlineSmall)
            }
            notice?.let { Text(it.message, color = MaterialTheme.colorScheme.error) }
            val progress = state?.takeIf { it.id == log.id } ?: PlaybackStatus(log.id)
            val length = progress.durationMillis.takeIf { it > 0 } ?: log.durationMillis
            SavedRecordingWaveform(
                waveforms,
                file,
                log.durationMillis,
                progress.positionMillis,
                length,
                playback::seek,
            )
            PlayPauseButton(progress.playing, "recording", onToggle)
            PlaybackOptions(progress.copy(durationMillis = length), playback)
        }
    }
}

@Composable
private fun PlaybackOptions(state: PlaybackStatus, controls: VoicePlayback) {
    var options by rememberSaveable(state.id) { mutableStateOf(true) }
    val length = state.durationMillis
    Column {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "${durationLabel(state.positionMillis)} / ${durationLabel(length)}",
                Modifier.weight(1f),
            )
            TextButton(
                onClick = { controls.skip(-5_000) },
                enabled = length > 0,
                modifier = Modifier.semantics { contentDescription = "Skip back 5 seconds" },
            ) {
                Text("−5s")
            }
            TextButton(
                onClick = { controls.skip(5_000) },
                enabled = length > 0,
                modifier = Modifier.semantics { contentDescription = "Skip forward 5 seconds" },
            ) {
                Text("+5s")
            }
            TextButton(
                onClick = { options = !options },
                modifier =
                    Modifier.semantics {
                        contentDescription =
                            if (options) "Hide playback options" else "Show playback options"
                    },
            ) {
                Text(if (options) "⌃" else "⌄")
            }
        }
        if (options) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    state.loop,
                    onClick = { controls.loop(!state.loop) },
                    label = { Text("Loop") },
                )
                FilterChip(
                    state.skipSilence,
                    onClick = { controls.skipSilence(!state.skipSilence) },
                    label = { Text("Skip silence") },
                )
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
