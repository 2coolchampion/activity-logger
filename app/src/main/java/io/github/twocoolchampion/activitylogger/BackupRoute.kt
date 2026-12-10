package io.github.twocoolchampion.activitylogger

import android.accounts.AccountManager
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun BackupRoute(onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state = remember(context) { DriveBackupState(context.applicationContext) }
    val repository = remember(context) { VoiceHistory.get(context) }
    var status by remember(context) { mutableStateOf(state.snapshot(null)) }
    var connection by remember(context) { mutableStateOf(BackupConnection.current(context)) }
    var confirmMetered by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var workingMessage by remember { mutableStateOf("Working…") }
    var message by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf(false) }
    var generations by remember { mutableStateOf<List<BackupGeneration>?>(null) }
    var restoreReview by remember { mutableStateOf<BackupRestoreReview?>(null) }
    var failedRemoval by remember { mutableStateOf<FailedRestoreRecording?>(null) }
    var switchAccount by remember { mutableStateOf(false) }
    var folders by remember { mutableStateOf<List<RemoteBackupFile>?>(null) }
    LaunchedEffect(context) {
        while (true) {
            connection = BackupConnection.current(context)
            status = withContext(Dispatchers.IO) { state.journalStatus(repository) }
            delay(1_250)
        }
    }

    fun runOnIo(progress: String = "Working…", action: suspend () -> Unit) {
        scope.launch {
            workingMessage = progress
            working = true
            message = null
            error = false
            try {
                runCatching {
                        withContext(Dispatchers.IO) { action() }
                        status = withContext(Dispatchers.IO) { state.journalStatus(repository) }
                    }
                    .onFailure { failure ->
                        when (failure) {
                            is CancellationException -> throw failure
                            is RestoreBlockedException ->
                                restoreReview = BackupRestoreReview.Blocked(failure.eligibility)
                            is Exception -> {
                                error = true
                                message = DriveBackup.errorMessage(failure)
                            }
                            else -> throw failure
                        }
                    }
            } finally {
                working = false
                workingMessage = "Working…"
            }
        }
    }

    fun startBackup(allowMetered: Boolean) {
        runOnIo {
            DriveBackup.requestSoon(context, forceVerify = true, allowMetered = allowMetered)
        }
    }

    fun authorizationComplete(result: AuthorizationResult) {
        generations = null
        folders = null
        runOnIo { DriveBackup.connect(context.applicationContext, result) }
    }

    val authorizationLauncher =
        rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) {
            result ->
            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                working = false
                message = "Google Drive was not connected."
            } else {
                val authorization =
                    runCatching {
                            Identity.getAuthorizationClient(context)
                                .getAuthorizationResultFromIntent(result.data!!)
                        }
                        .getOrNull()
                if (authorization == null) {
                    working = false
                    error = true
                    message =
                        "Google Drive authorization failed. Check your Google account and app setup."
                } else {
                    authorizationComplete(authorization)
                }
            }
        }

    fun authorize(email: String? = state.email) {
        working = true
        error = false
        message = null
        Identity.getAuthorizationClient(context)
            .authorize(DriveBackup.authorizationRequest(email))
            .addOnSuccessListener { result ->
                val resolution = result.pendingIntent
                if (result.hasResolution() && resolution != null) {
                    authorizationLauncher.launch(IntentSenderRequest.Builder(resolution).build())
                } else {
                    authorizationComplete(result)
                }
            }
            .addOnFailureListener {
                working = false
                error = true
                message =
                    "Could not connect Google Drive. Check Play Services, your Google account, and this build's Android OAuth registration."
            }
    }

    val accountPicker =
        rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result
            ->
            val email = result.data?.getStringExtra(AccountManager.KEY_ACCOUNT_NAME)
            if (result.resultCode == Activity.RESULT_OK && !email.isNullOrBlank()) authorize(email)
        }

    fun restore(chosen: BackupGeneration) {
        restoreReview = null
        runOnIo("Verifying and restoring backup…") {
            val operation = currentCoroutineContext()
            val accountId = state.accountId
            val destinationRevision = state.destinationRevision
            repository.restoreGeneration(
                chosen,
                activateWith = { activate ->
                    synchronized(DriveBackup.lock) {
                        operation.ensureActive()
                        check(
                            state.accountId == accountId &&
                                state.destinationRevision == destinationRevision
                        ) {
                            "The linked Google Drive account or backup folder changed."
                        }
                        activate()
                        state.updateStatus("Restore verified. Your local journal is ready.")
                    }
                },
            ) {
                operation.ensureActive()
                DriveBackup.engine(context, state) { operation.isActive }
            }
            withContext(Dispatchers.Main) {
                message = "Restored and verified ${chosen.count} logs."
            }
        }
    }

    BackupScreen(
        BackupScreenState(
            status,
            connection,
            working,
            workingMessage,
            message,
            error,
            generations,
            restoreReview,
            failedRemoval,
            confirmMetered,
            switchAccount,
            folders,
        )
    ) { event ->
        when (event) {
            BackupScreenEvent.Back -> onBack()
            BackupScreenEvent.Authorize -> authorize()
            BackupScreenEvent.ListFolders ->
                runOnIo {
                    val choices = DriveBackup.linkedDrive(context, state).writableFolders()
                    withContext(Dispatchers.Main) { folders = choices }
                }
            BackupScreenEvent.DismissFolders -> folders = null
            is BackupScreenEvent.ChooseFolder -> {
                folders = null
                runOnIo {
                    synchronized(DriveBackup.lock) {
                        val folder =
                            if (event.newName != null || event.folderId != null) {
                                val drive = DriveBackup.linkedDrive(context, state)
                                if (event.newName != null) drive.createFolder(event.newName)
                                else drive.destination(checkNotNull(event.folderId))
                            } else null
                        state.setDestination(folder)
                    }
                    DriveBackup.requestSoon(context, forceVerify = true)
                    withContext(Dispatchers.Main) { generations = null }
                }
            }
            BackupScreenEvent.BackupNow -> {
                connection = BackupConnection.current(context)
                if (connection.internet && !connection.unmetered) confirmMetered = true
                else startBackup(allowMetered = false)
            }
            BackupScreenEvent.DismissMetered -> confirmMetered = false
            is BackupScreenEvent.ConfirmMetered -> {
                confirmMetered = false
                startBackup(allowMetered = event.allow)
            }
            BackupScreenEvent.CopyDiagnostics -> {
                val pending = status.pendingCount
                runOnIo {
                    val report =
                        BackupDiagnostics(context)
                            .report(
                                state,
                                BackupConnection.current(context),
                                DriveBackup.workSummary(context),
                                pending,
                            )
                    withContext(Dispatchers.Main) {
                        context
                            .getSystemService(ClipboardManager::class.java)
                            .setPrimaryClip(
                                ClipData.newPlainText("Activity Logger backup diagnostics", report)
                            )
                        message = "Backup diagnostics copied."
                    }
                }
            }
            BackupScreenEvent.ListGenerations ->
                runOnIo {
                    val available = DriveBackup.engine(context, state).generations()
                    withContext(Dispatchers.Main) { generations = available }
                }
            is BackupScreenEvent.ReviewRestore ->
                runOnIo {
                    val review =
                        reviewBackupRestore(event.generation, repository::restoreEligibility)
                    withContext(Dispatchers.Main) { restoreReview = review }
                }
            BackupScreenEvent.DismissRestoreReview -> restoreReview = null
            BackupScreenEvent.ConfirmRestore -> {
                (restoreReview as? BackupRestoreReview.Confirm)?.let { restore(it.generation) }
            }
            BackupScreenEvent.SwitchAccount -> switchAccount = true
            BackupScreenEvent.DismissAccountSwitch -> switchAccount = false
            BackupScreenEvent.ChooseAccount -> {
                switchAccount = false
                accountPicker.launch(
                    AccountManager.newChooseAccountIntent(
                        null,
                        null,
                        arrayOf("com.google"),
                        null,
                        null,
                        null,
                        null,
                    )
                )
            }
            BackupScreenEvent.Disconnect -> {
                DriveBackup.disconnect(context)
                status = state.snapshot(null)
                generations = null
                message = null
            }
            is BackupScreenEvent.ReviewFailedRemoval -> failedRemoval = event.recording
            BackupScreenEvent.DismissFailedRemoval -> failedRemoval = null
            BackupScreenEvent.ConfirmFailedRemoval -> {
                val recording = failedRemoval
                failedRemoval = null
                if (recording != null) {
                    restoreReview = null
                    runOnIo {
                        repository.removeFailedRecording(recording)
                        val remaining = repository.restoreEligibility()
                        withContext(Dispatchers.Main) {
                            restoreReview =
                                remaining
                                    .takeIf { it.reasons.isNotEmpty() }
                                    ?.let { BackupRestoreReview.Blocked(it) }
                            message = "Failed recording removed."
                        }
                    }
                }
            }
        }
    }
}

internal fun reviewBackupRestore(
    generation: BackupGeneration,
    readEligibility: () -> RestoreEligibility,
): BackupRestoreReview {
    val eligibility = readEligibility()
    return if (eligibility.reasons.isEmpty()) BackupRestoreReview.Confirm(generation)
    else BackupRestoreReview.Blocked(eligibility)
}

internal fun driveFolderId(input: String): String? {
    val value = input.trim()
    if (BackupArchive.remoteId.matches(value)) return value
    val uri = Uri.parse(value)
    if (uri.scheme != "https" || uri.host != "drive.google.com" || uri.userInfo != null) return null
    val segments = uri.pathSegments
    val folderIndex = segments.indexOf("folders")
    val folder =
        if (folderIndex >= 0) segments.getOrNull(folderIndex + 1)
        else if (uri.path == "/open") uri.getQueryParameter("id") else null
    return folder?.takeIf(BackupArchive.remoteId::matches)
}
