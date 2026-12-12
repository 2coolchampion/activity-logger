import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const adr = readFileSync(new URL('../../docs/adr/0017-text-stream-engine.md', import.meta.url), 'utf8');

test('Step 0 distinguishes local evidence from pending live isolate verification', () => {
  assert.match(adr, /locally verifiable .*Step 0 gates/);
  assert.match(adr, /[Ll]ive Cloudflare edge[^.]*128 MiB per isolate[^.]*before production/);
  assert.match(adr, /#94 Guardrails/);
  assert.doesNotMatch(adr, /passed every .*Step 0 gate/);
});

test('Wrangler RSS compares individual workerd peaks against hello-world', () => {
  assert.match(adr, /maximum individual workerd process peak RSS was 245\.61 MiB/);
  assert.match(adr, /113\.95 MiB above the 131\.67 MiB hello-world workerd process peak/);
});
