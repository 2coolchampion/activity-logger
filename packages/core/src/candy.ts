import { z } from 'zod';
import { ActionValidationError } from './actions/contract.ts';
import type { candyPolicy } from './actions/library.ts';

export const generatedImage = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  httpStatus: z.literal(200),
  transparent: z.literal(true),
  latencyMs: z.int().nonnegative(),
  quality: z.number().min(0).max(1),
  costMicros: z.int().nonnegative(),
});
export type CandyPolicy = z.output<typeof candyPolicy>;
export function passesCanary(result: unknown, policy: CandyPolicy) {
  const parsed = generatedImage.safeParse(result);
  return (
    parsed.success &&
    parsed.data.latencyMs <= policy.max_latency_ms &&
    parsed.data.costMicros <= policy.max_cost_micros &&
    parsed.data.quality >= policy.min_quality
  );
}
export interface CandyState {
  active_model_id: string;
  previous_model_id: string | null;
  candidate: string | null;
  blocked: string | null;
  health: 'ready' | 'pending' | 'failed';
  trial: string | null;
}
export const initialCandy: CandyState = {
  active_model_id: 'gemini-nano-banana-3',
  previous_model_id: null,
  candidate: null,
  blocked: null,
  health: 'ready',
  trial: null,
};
export type CandyEvent =
  | { type: 'propose'; model: string; trial: string }
  | { type: 'complete'; model: string; trial: string; pass: boolean }
  | { type: 'rollback' };
export function stepCandy(s: CandyState, e: CandyEvent): CandyState {
  switch (e.type) {
    case 'propose':
      if (s.trial || e.model === s.blocked || e.model === s.active_model_id) return s;
      return { ...s, trial: e.trial, candidate: e.model, health: 'pending' };
    case 'complete':
      if (e.trial !== s.trial || e.model !== s.candidate) return s;
      return {
        ...s,
        candidate: null,
        trial: null,
        health: e.pass ? 'ready' : 'failed',
        ...(e.pass ? { previous_model_id: s.active_model_id, active_model_id: e.model } : {}),
      };
    case 'rollback':
      if (!s.previous_model_id) return s;
      return { ...initialCandy, active_model_id: s.previous_model_id, blocked: s.active_model_id };
  }
}

// A closed SVG grammar. No text nodes, entities, links, style, foreign
// namespaces or arbitrary attribute values are copied into the result.
export function sanitizeCandySvg(svg: string) {
  const invalid = (): never => {
    throw new ActionValidationError();
  };
  if (svg.length > 65536) invalid();
  const stack: string[] = [];
  let output = '',
    rest = svg.trim();
  while (rest) {
    const match = /^<(\/?)(svg|g|path|rect|circle|ellipse|line|polyline|polygon)\b([^<>]*?)(\/?)>/.exec(rest);
    if (!match) return invalid();
    const [, closing, tag, attrs, self] = match;
    if (closing) {
      if (self || attrs?.trim() || stack.pop() !== tag) invalid();
      output += '</' + tag + '>';
    } else {
      if ((tag === 'svg') !== !output || (output && !stack.length) || stack.length > 32) invalid();
      output += '<' + tag;
      const used = new Set<string>();
      let tail = attrs!;
      while (tail.trim()) {
        const attr = /^\s+([a-zA-Z-]+)\s*=\s*"([^"]*)"/.exec(tail);
        if (!attr) return invalid();
        const key = attr[1]!,
          value = attr[2]!;
        if (used.has(key)) invalid();
        used.add(key);
        if (key === 'xmlns' && tag === 'svg') {
          if (value !== 'http://www.w3.org/2000/svg') invalid();
        } else if (['fill', 'stroke'].includes(key)) {
          if (!/^(?:#[a-fA-F0-9]{3,8}|[a-zA-Z]{1,24})$/.test(value)) invalid();
        } else if (key === 'd') {
          if (!/^[MmZzLlHhVvCcSsQqTtAaEe0-9.,+\s-]+$/.test(value)) invalid();
        } else if (
          !/^(viewBox|width|height|x|y|x1|x2|y1|y2|rx|ry|cx|cy|r|points|stroke-width|opacity)$/.test(key) ||
          !/^[\d+.,\s%-]+$/.test(value)
        )
          invalid();
        output += ' ' + key + '="' + value + '"';
        tail = tail.slice(attr[0].length);
      }
      if (tag === 'svg' && !used.has('xmlns')) output += ' xmlns="http://www.w3.org/2000/svg"';
      if (!self) stack.push(tag!);
      output += self ? '/>' : '>';
    }
    rest = rest.slice(match[0].length).trimStart();
  }
  if (!output || stack.length) invalid();
  return output;
}
