import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, reconcile, audit, head, load, stage, lockState, prepare, discard } from './releases.mjs';
import { authorize, deploymentStep, check, fingerprint, preview } from './skill-bundle.mjs';

function privateDirectory(dir) {
  check(fs.realpathSync.native(dir) === dir);
  const stat = fs.lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  return [stat.dev, stat.ino];
}

function settings(path) {
  const config = JSON.parse(fs.readFileSync(path, 'utf8'));
  const { origin, root, state, skill_id, destination, scope = 'global' } = config;
  check(config.enabled === true && destination === 'harness');
  check(new URL(origin).protocol === 'https:' && new URL(origin).origin === origin);
  check(typeof skill_id === 'string' && typeof scope === 'string');
  check(root !== state && !state.startsWith(root + '/') && !root.startsWith(state + '/'));
  const identities = [root, state].map(privateDirectory);
  const binding = fingerprint([origin, root, state, identities, skill_id, scope, destination]);
  return { origin, root, state, skill_id, scope, destination, binding, stateId: fingerprint(identities[1]) };
}

export async function deploy(path, verb, id, token, post = fetch) {
  check(['preview', 'apply', 'rollback'].includes(verb));
  const config = settings(path);
  const { state, binding } = config;
  const operation = randomUUID();
  let lock, next;
  audit(state, operation, verb, 'attempt');
  let switching = false;
  try {
    lock = lockState(state);
    const report = async (request, step) => {
      check(settings(path).binding === binding);
      const run = await deploymentStep(config, token, post, request, step);
      check(settings(path).binding === binding);
      return run;
    };
    const current = await reconcile(config, report);
    const installed = current && load(config, current);
    const reference = ({ operation_id, id, digest, lineage, source_revision }) => ({
      operation_id,
      id,
      digest,
      lineage,
      source_revision,
    });
    const releases = installed ? { installed: reference(installed) } : {};
    let recovery;
    if (verb === 'rollback') {
      check(installed?.previous && current.id === id);
      recovery = load(config, installed.previous);
      releases.recovery = reference(recovery);
    }
    const live = await authorize(config, token, post, releases);
    check(settings(path).binding === binding);
    const review = preview(binding, live, current?.id ?? null, installed?.manifest);
    if (verb === 'preview') {
      check(id === undefined);
      audit(state, operation, verb, 'reviewed');
      return review;
    }

    let bundle = live,
      previous = current;
    if (verb === 'apply') {
      check(id === review.preview_id);
      if (installed?.digest === live.digest && installed.source_revision === live.source_revision) {
        audit(state, operation, verb, 'unchanged');
        return { current_id: current.id, digest: live.digest };
      }
    } else {
      bundle = recovery;
      previous = bundle.previous;
    }
    next = stage(config, bundle, previous, operation);
    const request = {
      ...releases,
      verb,
      binding,
      operation_id: operation,
      source_revision: live.source_revision,
      next: reference(load(config, next)),
    };
    const fresh = await authorize(config, token, post, releases);
    check(settings(path).binding === binding);
    check(preview(binding, fresh, current?.id ?? null).preview_id === review.preview_id);
    check(fingerprint(head(config)) === fingerprint({ current, pending: null, committed: false }));
    prepare(config, current, next, request);
    switching = true;
    const run_id = await report(request, 'dispatch');
    check(
      fingerprint(head(config)) === fingerprint({ current, pending: { next, request }, committed: false }),
    );
    if (current) load(config, current);
    if (recovery) load(config, installed.previous);
    load(config, next);
    prepare(config, current, next, request, run_id);
    audit(state, operation, verb, 'prepared');
    activate(config, current, next);
    await reconcile(config, report, false);
    return { current_id: next.id, digest: bundle.digest, run_id };
  } catch {
    try {
      check(fingerprint(privateDirectory(state)) === config.stateId);
      audit(state, operation, verb, switching ? 'uncertain' : 'refused');
      if (next && !switching) discard(config, next);
    } catch {
      // Leave uncertain state for reconciliation. Never expose a filesystem path.
    }
    throw new Error('Skill deployment unavailable');
  } finally {
    lock?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [verb, path, id, ...extra] = process.argv.slice(2);
    check(!extra.length);
    console.log(JSON.stringify(await deploy(path, verb, id, process.env.ACTIVITY_LOGGER_TOKEN)));
  } catch {
    console.error(
      'Skill deployment unavailable. Check authorization and inspect a fresh preview before retrying.',
    );
    process.exitCode = 1;
  }
}
