import { z } from 'zod';
import { ActionValidationError, sha256Hex } from './actions/contract.ts';
const scalar = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}\p{Cs}\p{Cf}\u2028\u2029]+$/u);
export const skillMetadata = z.strictObject({
  name: scalar,
  description: scalar,
  triggers: z.array(scalar).max(32),
  version: scalar,
});
type File = { relative_path: string; content: string };
export function safePath(path: string) {
  const parts = path.split('/');
  return (
    path.length <= 200 &&
    parts.length <= 8 &&
    parts.every(
      (p) =>
        /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/.test(p) &&
        !p.endsWith('.') &&
        !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p),
    )
  );
}
export async function skillBundle(raw: unknown, body: string, files: File[]) {
  const meta = skillMetadata.parse(raw);
  const document = [
    '---',
    ...Object.entries(meta).map(([k, v]) => k + ': ' + JSON.stringify(v)),
    '---',
    body,
    '',
  ].join('\n');
  const compare = (a: File, b: File) =>
    a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0;
  const resources = files.toSorted(compare);
  const all = [...resources, { relative_path: 'SKILL.md', content: document }].sort(compare);
  const seen = new Set<string>(),
    directories = new Map<string, string>();
  let bytes = 0;
  if (!body.trim() || files.length > 64) throw new ActionValidationError();
  for (const { relative_path: path, content } of all) {
    const key = path.toLowerCase();
    bytes += new TextEncoder().encode(content).length;
    if (
      !safePath(path) ||
      seen.has(key) ||
      directories.has(key) ||
      bytes > 262144 ||
      /[\0\p{Cs}]/u.test(content)
    )
      throw new ActionValidationError();
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const dir = path.slice(0, i),
        fold = dir.toLowerCase();
      if (seen.has(fold) || (directories.has(fold) && directories.get(fold) !== dir))
        throw new ActionValidationError();
      directories.set(fold, dir);
    }
    seen.add(key);
  }
  const manifest = await Promise.all(
    all.map(async ({ relative_path, content }) => ({ relative_path, sha256: await sha256Hex(content) })),
  );
  return {
    version: meta.version,
    document,
    resources,
    manifest,
    digest: await sha256Hex(JSON.stringify(manifest.map((f) => [f.relative_path, f.sha256]))),
  };
}
