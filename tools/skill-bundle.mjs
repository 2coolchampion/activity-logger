import { createHash } from 'node:crypto';

export function check(condition) {
  if (!condition) throw new Error('Skill deployment refused');
}

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = (value) => hash(JSON.stringify(value));
export const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function paths(manifest) {
  check(Array.isArray(manifest) && manifest.length >= 1 && manifest.length <= 65);
  const names = new Map();
  let previous = '';
  for (const { relative_path: path, sha256 } of manifest) {
    check(typeof path === 'string' && path > previous && path.length <= 200 && isHash(sha256));
    previous = path;
    const parts = path.split('/');
    check(parts.length <= 8);
    let prefix = '';
    for (const [i, part] of parts.entries()) {
      check(
        /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/.test(part) &&
          !part.endsWith('.') &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
      );
      prefix += '/' + part;
      const key = prefix.toLowerCase();
      const kind = i === parts.length - 1 ? 'file' : 'dir';
      const existing = names.get(key);
      check(!existing || (kind === 'dir' && existing === prefix));
      names.set(key, kind === 'dir' ? prefix : true);
    }
  }
  check(manifest.some((f) => f.relative_path === 'SKILL.md'));
}

export function verify(manifest, digest, files) {
  paths(manifest);
  check(files.size === manifest.length);
  let size = 0;
  const pairs = manifest.map(({ relative_path: path, sha256 }) => {
    const bytes = files.get(path);
    check(bytes && (size += bytes.length) <= 256 * 1024 && hash(bytes) === sha256);
    return [path, sha256];
  });
  check(fingerprint(pairs) === digest);
}

async function invoke(config, token, post, action, input) {
  const { origin, skill_id, scope, destination } = config;
  check(typeof token === 'string' && token.length > 0);
  const response = await post(origin + '/v2/actions/' + action, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ skill_id, scope, destination, ...input }),
  });
  check(response.status === 200);
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    check((total += chunk.length) <= 2 * 1024 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
export async function deploymentStep(config, token, post, request, step) {
  const result = await invoke(config, token, post, 'skill_deployment_step', { ...request, step });
  check(
    result.operation_id === request.operation_id &&
      result.status === { dispatch: 'pending', success: 'ready', failure: 'failed' }[step] &&
      ((step === 'failure' && result.run_id === null) ||
        (typeof result.run_id === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.run_id))),
  );
  return result.run_id;
}
export async function authorize(config, token, post, releases) {
  const result = await invoke(config, token, post, 'authorize_skill_deployment', releases);
  const { document, resources, digest, lineage, source_revision, version } = result;
  check(isHash(lineage) && isHash(source_revision) && typeof version === 'string');
  check(Array.isArray(resources) && resources.length <= 64);
  const files = new Map();
  for (const { relative_path, content } of [{ relative_path: 'SKILL.md', content: document }, ...resources]) {
    check(
      !files.has(relative_path) &&
        typeof content === 'string' &&
        content.isWellFormed() &&
        !content.includes('\0'),
    );
    files.set(relative_path, Buffer.from(content));
  }
  const manifest = result.manifest.map(({ relative_path, sha256 }) => ({ relative_path, sha256 }));
  verify(manifest, digest, files);
  return { manifest, digest, lineage, source_revision, files };
}

export function preview(binding, bundle, current_id, installed = []) {
  const { manifest, digest, lineage, source_revision } = bundle;
  const old = new Map(installed.map((f) => [f.relative_path, f.sha256]));
  const added = [],
    replaced = [];
  for (const { relative_path, sha256 } of manifest) {
    if (!old.has(relative_path)) added.push(relative_path);
    else if (old.get(relative_path) !== sha256) replaced.push(relative_path);
    old.delete(relative_path);
  }
  const preview_id = fingerprint([binding, lineage, source_revision, digest, current_id]);
  return { preview_id, current_id, manifest, digest, added, replaced, removed: [...old.keys()] };
}
