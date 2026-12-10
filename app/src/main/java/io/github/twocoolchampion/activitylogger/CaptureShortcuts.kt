package io.github.twocoolchampion.activitylogger

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.util.Log

internal fun registerCaptureShortcuts(
    context: Context,
    voiceActivity: Class<out Activity>,
    noteActivity: Class<out Activity>,
) {
    val manager = context.getSystemService(ShortcutManager::class.java) ?: return
    try {
        val present = manager.dynamicShortcuts.mapTo(mutableSetOf()) { it.id }
        val shortcuts = buildList {
            if ("record-voice" !in present) {
                add(
                    captureShortcut(
                        context,
                        "record-voice",
                        voiceActivity,
                        R.string.record_voice,
                        R.drawable.ic_launcher,
                    )
                )
            }
            if ("write-note" !in present) {
                add(
                    captureShortcut(
                        context,
                        "write-note",
                        noteActivity,
                        R.string.capture_write_note,
                        R.drawable.ic_capture_note,
                    )
                )
            }
        }
        if (shortcuts.isNotEmpty()) manager.addDynamicShortcuts(shortcuts)
    } catch (error: RuntimeException) {
        Log.w("CaptureShortcuts", "Could not register launcher shortcuts", error)
    }
}

private fun captureShortcut(
    context: Context,
    id: String,
    activity: Class<out Activity>,
    label: Int,
    icon: Int,
): ShortcutInfo =
    ShortcutInfo.Builder(context, id)
        .setActivity(ComponentName(context, MainActivity::class.java))
        .setIntent(Intent(Intent.ACTION_VIEW).setClass(context, activity))
        .setShortLabel(context.getString(label))
        .setIcon(Icon.createWithResource(context, icon))
        .build()
