package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

internal enum class JournalAppearance(val title: String) {
    SYSTEM("System"),
    LIGHT("Light"),
    DARK("Dark"),
}

@Composable
internal fun JournalTheme(appearance: JournalAppearance, content: @Composable () -> Unit) {
    val dark =
        when (appearance) {
            JournalAppearance.SYSTEM -> isSystemInDarkTheme()
            JournalAppearance.DARK -> true
            JournalAppearance.LIGHT -> false
        }
    val colors =
        if (dark) {
            darkColorScheme(primary = Color(0xFF9DD5C5), surface = Color(0xFF131C19))
        } else {
            lightColorScheme(primary = Color(0xFF174E46), surface = Color(0xFFF7F9F6))
        }
    MaterialTheme(colorScheme = colors, content = content)
}
