package io.github.twocoolchampion.activitylogger

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun ReplacementEnrollmentPanel(model: ReplacementEnrollmentModel, close: () -> Unit) {
    val context = LocalContext.current
    val current = model.attempt
    val review = current?.review
    var browserMissing by remember { mutableStateOf(false) }
    val openBrowser: (String) -> Unit = { url ->
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
            browserMissing = false
        } catch (_: ActivityNotFoundException) {
            browserMissing = true
        }
    }
    BackHandler(enabled = current?.confirmed != true) { model.cancel(close) }
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(if (review == null) "Join a synced journal" else "Review synced journal",
            style = MaterialTheme.typography.headlineSmall)
        if (review != null) {
            val latest = review.latestAcceptedChangeAtMs?.let {
                val last = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).withZone(ZoneId.systemDefault())
                    .format(Instant.ofEpochMilli(it))
                "Latest accepted cloud change: $last"
            } ?: "Latest accepted change time unavailable"
            Text(review.journalName, style = MaterialTheme.typography.titleLarge)
            Text(latest)
            if (review.oldPhoneEnrolled) {
                Text("Old phone: Enrolled")
                Text("Your old phone may have notes saved only on that device.")
            } else {
                Text("Old phone: Removed")
            }
        } else if (current == null && !model.busy) {
            OutlinedTextField(
                model.origin, { model.origin = it }, label = { Text("Fixture HTTPS origin") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), singleLine = true,
            )
        } else if (current?.reviewProof == null && !model.busy) {
            Text("Sign in with your Activity Logger owner access code in the browser, then return to the app.")
        }

        if (model.busy) {
            Text(if (current?.confirmed == true) "Verifying the accepted journal…" else "Checking journal setup…")
        }
        model.failure?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (browserMissing) Text("Install a browser to sign in.", color = MaterialTheme.colorScheme.error)
        if (current == null && !model.busy) {
            ManageSyncedPhonesButton(FixtureConnection.httpsOrigin(model.origin)) { browserMissing = it }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (current?.confirmed != true) TextButton(onClick = { model.cancel(close) }, enabled = !model.busy) {
                Text("Cancel")
            }
            when {
                model.failure != null && current != null -> Button(onClick = { model.retry(openBrowser) }, enabled = !model.busy) {
                    Text("Retry")
                }
                review != null && current.confirmed == false -> Button(onClick = model::join, enabled = !model.busy) {
                    Text("Join this journal")
                }
                review == null && current?.reviewProof == null -> Button(
                    onClick = { model.begin(openBrowser) }, enabled = !model.busy,
                ) { Text("Continue in browser") }
            }
        }
    }
}

@Composable
internal fun ReplacementJournalBanner(model: ReplacementEnrollmentModel) {
    val context = LocalContext.current
    var showRecovered by remember { mutableStateOf(false) }
    var browserMissing by remember { mutableStateOf(false) }
    val enrolled = checkNotNull(model.enrolled)
    Column(Modifier.padding(vertical = 8.dp)) {
        Text(enrolled.journalName, style = MaterialTheme.typography.titleLarge)
        Text("Phone ID ${enrolled.installationId}", style = MaterialTheme.typography.bodySmall)
        if (model.cloudAccessRemoved) Text("Cloud access was removed. Notes stay on this device.")
        else if (model.savedOnDevice) Text("Saved on this device. Waiting to sync.")
        ManageSyncedPhonesButton(enrolled.connection.origin) { browserMissing = it }
        if (browserMissing) Text("Install a browser to manage synced phones.", color = MaterialTheme.colorScheme.error)
        if (model.deletionConflicts.isNotEmpty()) {
            Text("A newer cloud version was kept for a note you tried to delete.")
            TextButton(onClick = model::dismissDeletionConflicts) { Text("Dismiss") }
        }
        if (model.recovered.isNotEmpty()) TextButton(onClick = { showRecovered = true }) { Text("View saved edits") }
    }
    if (showRecovered) {
        AlertDialog(
            onDismissRequest = { showRecovered = false },
            title = { Text("Saved edits") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    model.recovered.forEach { text ->
                        Text(text)
                        TextButton(onClick = {
                            context.getSystemService(ClipboardManager::class.java)
                                .setPrimaryClip(ClipData.newPlainText("Saved edit", text))
                        }) { Text("Copy saved text") }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { showRecovered = false }) { Text("Close") } },
        )
    }
}

@Composable
private fun ManageSyncedPhonesButton(origin: String?, browserMissing: (Boolean) -> Unit) {
    val context = LocalContext.current
    TextButton(enabled = origin != null, onClick = {
        if (origin != null) {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("$origin/v1/replacement/devices"))
                .addCategory(Intent.CATEGORY_BROWSABLE)
            try {
                context.startActivity(intent)
                browserMissing(false)
            } catch (_: ActivityNotFoundException) {
                browserMissing(true)
            }
        }
    }) { Text("Manage synced phones") }
}
