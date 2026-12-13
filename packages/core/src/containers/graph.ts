import { z } from 'zod';

export type InclusionGraph = ReadonlyMap<string, readonly string[]>;
export type ContainerCycle = { ok: false; code: 'recursive_container_cycle'; cyclePath: string[] };

// A unique destination is a forwarding link. A branching Container has
// identity of its own. Check *all* branches even when forwarding stops.
export function resolveCanonical(root: string, graph: InclusionGraph) {
  const result = resolveContainerPath(root, graph);
  return result.ok ? { ok: true as const, entityId: result.entityId } : result;
}
export function resolveContainerPath(
  root: string,
  graph: InclusionGraph,
): ContainerCycle | { ok: true; entityId: string; path: string[] } {
  const active = new Set<string>(),
    done = new Set<string>();
  const stack = [{ id: root, next: 0 }];
  while (stack.length) {
    const frame = stack.at(-1)!;
    active.add(frame.id);
    const child = graph.get(frame.id)?.[frame.next++];
    if (child === undefined) {
      active.delete(frame.id);
      done.add(frame.id);
      stack.pop();
    } else if (active.has(child)) {
      const path = [...active];
      return {
        ok: false,
        code: 'recursive_container_cycle',
        cyclePath: [...path.slice(path.indexOf(child)), child],
      };
    } else if (!done.has(child)) stack.push({ id: child, next: 0 });
  }
  const path = [root];
  let entityId = root;
  while (true) {
    const children = graph.get(entityId);
    if (!children?.length || children.some((id) => id !== children[0])) return { ok: true, entityId, path };
    entityId = children[0]!;
    path.push(entityId);
  }
}

const marker = z.strictObject({
  startUtf16: z.int().nonnegative(),
  endUtf16: z.int().positive(),
  isSecret: z.boolean(),
});
const clipboard = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('live'), entityId: z.string().min(1), isSecret: z.boolean() }),
  z.strictObject({
    kind: z.literal('plain'),
    plainText: z.string(),
    isSecret: z.boolean(),
    markers: z.array(marker),
  }),
]);
export type ContainerClipboard = z.output<typeof clipboard>;
function checked(value: unknown, streamer: boolean) {
  const parsed = clipboard.safeParse(value);
  if (!parsed.success) return null;
  const payload = parsed.data;
  if (streamer && payload.isSecret) return null;
  if (
    payload.kind === 'plain' &&
    payload.markers.some(
      (m) => m.startUtf16 >= m.endUtf16 || m.endUtf16 > payload.plainText.length || (streamer && m.isSecret),
    )
  )
    return null;
  return payload;
}
export function serializeContainerClipboard(value: ContainerClipboard, streamerMode = true) {
  const payload = checked(value, streamerMode);
  return payload && JSON.stringify(payload);
}
export function deserializeContainerClipboard(raw: string, streamerMode = true) {
  try {
    return checked(JSON.parse(raw), streamerMode);
  } catch {
    return null;
  }
}
