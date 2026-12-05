import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const app = 'io.github.twocoolchampion.activitylogger';
const serial = process.env.ANDROID_SERIAL;
const run = promisify(execFile);

export function enrollmentPhases(t, relay, notes) {
  return androidPhases(t, 'enrollment_phase', relay, notes);
}

export function androidPhases(t, instrumentArgument, relay, notes) {
  const pids = new Set();
  const args = Object.entries({ fixture_origin: relay.origin, fixture_cert: relay.cert.toString('base64'), ...notes })
    .flatMap(([name, value]) => ['-e', name, value]);
  return async (name, signIn) => {
    await adbShell('am', 'force-stop', app);
    const operation = adbShell('am', 'instrument', '-w', '-r', '-e', instrumentArgument, name,
      ...args, `${app}.test/${app}.RestoreProbeInstrumentation`);
    const complete = operation.then(({ stdout }) => {
      assert.match(stdout, /INSTRUMENTATION_STATUS_CODE: 0\b/, stdout);
      assert.doesNotMatch(stdout, /INSTRUMENTATION_STATUS_CODE: -\d/, stdout);
      const pid = stdout.match(/INSTRUMENTATION_RESULT: fixture_pid=(\d+)/)?.[1];
      assert.ok(pid && !pids.has(pid), `New process required for ${name}`);
      pids.add(pid);
      t.diagnostic(`${name} passed (Android PID ${pid})`);
    });
    if (signIn) await Promise.all([complete, browserUrl(operation.child.stdout).then(signIn)]);
    else await complete;
  };
}

function browserUrl(stream) {
  return new Promise((resolve, reject) => {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', function read(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      const prefix = 'INSTRUMENTATION_STATUS: fixture_browser_url=';
      for (const line of lines) {
        if (line.startsWith(prefix)) {
          stream.removeListener('data', read);
          resolve(line.slice(prefix.length));
          return;
        }
      }
    });
    stream.once('end', () => reject(new Error('Android did not open the owner sign-in URL in the browser')));
  });
}

export async function completeBrowserSignIn(relay, ownerCode, openedUrl) {
  const started = relay.requests.find(({ started }) => started?.signInUrl === openedUrl)?.started;
  assert.ok(started, 'The Android browser intent must open the URL returned by the Worker');
  const signIn = new URL(openedUrl);
  assert.equal(signIn.origin, relay.origin);
  const page = await relay.browserRequest(signIn);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  const form = page.body.match(/<form\b([^>]*)>/i)?.[1];
  assert.match(form ?? '', /\bmethod=["']post["']/i);
  assert.match(page.body, /<input\b[^>]*\bname=["']code["']/i);
  const action = form?.match(/\baction=["']([^"']*)["']/i)?.[1];
  const target = new URL(action || signIn.href, signIn);
  assert.equal(target.origin, signIn.origin);
  const body = new URLSearchParams({ code: ownerCode }).toString();
  const signedIn = await relay.browserRequest(target, { method: 'POST', headers: {
    Origin: signIn.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
  }, body });
  assert.equal(signedIn.status, 200);
  const href = signedIn.body.match(/\bhref=["'](io\.github\.twocoolchampion\.activitylogger\.enrollment:\/\/callback\?[^"']+)["']/i)?.[1];
  assert.ok(href, 'The owner sign-in form must return the Android callback');
  const callback = new URL(href.replaceAll('&amp;', '&'));
  assert.equal(callback.searchParams.get('requestId'), started.requestId);
  assert.match(callback.searchParams.get('reviewProof') ?? '', /^[a-f0-9]{64}$/);
  const { stdout } = await adbShell('am', 'start', '-W', '-a', 'android.intent.action.VIEW',
    '-c', 'android.intent.category.BROWSABLE', '-d', callback.href);
  assert.match(stdout, /Status: ok/, stdout);
}

export async function adb(...args) {
  const { stdout } = await run('adb', ['-s', serial, ...args], { timeout: 30_000 });
  return stdout;
}

export function adbShell(...args) {
  const command = args.map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
  return run('adb', ['-s', serial, 'shell', command], { timeout: 120_000, maxBuffer: 1024 * 1024 });
}
