import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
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
let stopping = false;
let requestStop;
const stopped = new Promise((resolve) => { requestStop = resolve; });
function stop() {
  stopping = true;
  requestStop();
}
function checkRunning() {
  if (stopping) throw new Error('The rehearsal was stopped.');
}
async function reversePorts() {
  const { stdout } = await adb('reverse', '--list');
  return stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).slice(-2));
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  if (!serial || process.argv.length !== 3 || serial.startsWith('-')) {
    throw new Error('Run node run-handset-rehearsal.mjs <ADB device serial> from agent-access.');
  }
  const { stdout } = await adb('get-state');
  checkRunning();
  if (stdout.trim() !== 'device') throw new Error('Connect and authorize the handset with Android Debug Bridge.');
  const worker = await createRehearsal(session, 'wrangler.release-rehearsal.jsonc');
  checkRunning();
  await worker.wrangleAsync('d1', 'migrations', 'apply', 'RELEASE_SYNC');
  checkRunning();
  await worker.wrangleAsync('d1', 'execute', 'RELEASE_SYNC', '--command',
    "INSERT INTO synced_fixture_journals (journal, active) VALUES ('release-rehearsal-staged', 0)");
  checkRunning();
  await worker.start({ RELEASE_SYNC_STAGING: 'true', RELEASE_SYNC_READS: 'false', RELEASE_SYNC_JOURNAL: journal });
  checkRunning();
  const relay = await enrollmentHttpsRelay(session, worker, undefined, {
    startPath: stagingPath + '/start',
    allowRequest: (url) => url.pathname.startsWith(stagingPath + '/'),
  });
  checkRunning();
  const port = 'tcp:' + new URL(relay.origin).port;
  if ((await reversePorts()).some(([remote]) => remote === port)) throw new Error('That handset port already has an ADB reverse mapping.');
  checkRunning();
  // An interrupted ADB response can arrive after it created the mapping.
  session.after(async () => {
    if ((await reversePorts()).some(([remote, local]) => remote === port && local === port)) {
      await adb('reverse', '--remove', port);
    }
  });
  await adb('reverse', '--no-rebind', port, port);
  checkRunning();
  const fingerprint = createHash('sha256').update(new X509Certificate(relay.cert).raw).digest('hex');
  console.log([
    'Enter these values in Activity Logger Rehearsal.',
    `Rehearsal HTTPS origin: ${relay.origin}`,
    `Host certificate fingerprint: ${fingerprint}`,
    `Rehearsal owner code: ${worker.ownerCode}`,
    'Keep this terminal open for the entire rehearsal. Press Ctrl+C when finished.',
  ].join('\n'));
  await stopped;
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  for (const action of cleanup) {
    try { await action(); } catch { process.exitCode = 1; }
  }
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
