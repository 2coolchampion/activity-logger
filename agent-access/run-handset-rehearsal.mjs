import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { enrollmentHttpsRelay } from './test/enrollment-https-relay.mjs';
import { createRehearsal } from './test/release-rehearsal-worker.mjs';

const exec = promisify(execFile);
const serial = process.argv[2];
const journal = 'release-rehearsal-staged';
const stagingPath = '/v1/journal-staging';
const cleanup = [];
const session = { after(action) { cleanup.unshift(action); } };
const adb = (...args) => exec('adb', ['-s', serial, ...args], { timeout: 15_000 });

try {
  if (!serial || process.argv.length !== 3 || serial.startsWith('-')) {
    throw new Error('Run node run-handset-rehearsal.mjs <ADB device serial> from agent-access.');
  }
  const { stdout } = await adb('get-state');
  if (stdout.trim() !== 'device') throw new Error('Connect and authorize the handset with Android Debug Bridge.');
  const worker = await createRehearsal(session, 'wrangler.release-rehearsal.jsonc');
  worker.wrangle('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  worker.wrangle('d1', 'execute', 'RELEASE_SYNC', '--command',
    "INSERT INTO synced_fixture_journals (journal, active) VALUES ('release-rehearsal-staged', 0)");
  await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_READS: 'false', RELEASE_SYNC_JOURNAL: journal });
  const relay = await enrollmentHttpsRelay(session, worker, undefined, {
    startPath: stagingPath + '/start',
    allowRequest: (url) => url.pathname.startsWith(stagingPath + '/'),
  });
  const port = 'tcp:' + new URL(relay.origin).port;
  await adb('reverse', '--no-rebind', port, port);
  session.after(() => adb('reverse', '--remove', port));
  const fingerprint = createHash('sha256').update(new X509Certificate(relay.cert).raw).digest('hex');
  console.log([
    'Enter these values in Activity Logger Rehearsal.',
    `Rehearsal HTTPS origin: ${relay.origin}`,
    `Host certificate fingerprint: ${fingerprint}`,
    `Rehearsal owner code: ${worker.ownerCode}`,
    'Keep this terminal open for the entire rehearsal. Press Ctrl+C when finished.',
  ].join('\n'));
  await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const action of cleanup) {
    try { await action(); } catch { process.exitCode = 1; }
  }
}
