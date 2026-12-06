# Disposable handset rehearsal

Install **Activity Logger Rehearsal** from the signed candidate for [Issue #15](https://github.com/2coolchampion/activity-logger/issues/15). It uses the separate package `io.github.twocoolchampion.activitylogger.rehearsal` and starts with its own empty journal. The ordinary Activity Logger app keeps its existing install. Use synthetic text and recordings. The rehearsal hides Google Drive and shared-note controls, and private text can travel only to the loopback host you connect.

## Set up the host

Use the source commit listed on the candidate release, Node.js 22 or later, OpenSSL, and [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools). Connect the handset to the host with USB debugging enabled and approve its ADB prompt. Use the serial printed by `adb devices`.

```sh
cd agent-access
npm ci
node run-handset-rehearsal.mjs <ADB_DEVICE_SERIAL>
```

The command starts a throwaway local Worker and database, creates a one-day TLS certificate and makes a USB reverse connection for its loopback HTTPS port. Keep the command running through the entire rehearsal, including application restarts. Record the displayed origin and certificate fingerprint for the connect fields. Use the disposable owner code from that terminal when the app prompts for it. Android verifies both the `127.0.0.1` certificate identity and the fingerprint entered for that session.

## Test on the handset

1. Open **Activity Logger Rehearsal**. Save two short synthetic text notes in the regular editor. Optionally add formatting, edit one note again, or record a short synthetic voice clip.
2. Open **Menu → Prepare private sync (rehearsal)**. Enter the HTTPS origin and certificate fingerprint printed by the host. Tap **Connect to rehearsal**, enter the locally generated owner code, and tap **Approve rehearsal**.
3. Check that the saved notes in the review are the ones you entered. Tap **Start private upload** and wait for **Private upload verified**. Open **Review activation**. Use **Keep private** once to confirm that the upload stays private. Open the review again and choose **Activate journal**.
4. Return to the journal and save an additional note. Open the rehearsal and choose **Sync pending notes**. To exercise a retry, disconnect the USB cable before sending, then reconnect and retry. If the device loses its ADB reverse mapping, run `adb -s <ADB_DEVICE_SERIAL> reverse tcp:<PORT> tcp:<PORT>` with the port in the original HTTPS origin while the host is still running.
5. Choose **Return to local use** and confirm. Check that the app reads **Local use restored**. Reopen the rehearsal and ordinary editor, verify the existing synthetic notes and any recording, then save another note locally.

Report the exact candidate and which steps completed on [Issue #15](https://github.com/2coolchampion/activity-logger/issues/15). Stop the host with Ctrl+C and uninstall **Activity Logger Rehearsal** to remove its disposable journal. Start with a new rehearsal install and host process for each new run.
