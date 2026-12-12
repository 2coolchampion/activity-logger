import { expect, test } from 'vitest';
import {
  validateAgainstJsonSchema as check,
  validateJsonSchemaDefinition as define,
} from '../src/schema-validator.ts';
import { parseScopeKey, computeFreshness } from '../src/scope-key.ts';

test('runtime definitions reject malformed, unsafe or unbounded constraints', () => {
  for (const schema of [
    null,
    [],
    { type: ['string', 'string'] },
    { required: 1 },
    { items: 3 },
    { minimum: '1' },
    { maxLength: -1 },
    { anyOf: [] },
    { pattern: '[' },
    { pattern: '(a+)+$' },
    { pattern: 'a'.repeat(257) },
    { description: '🐝'.repeat(20000) },
    JSON.parse('{"not":'.repeat(18) + '{}' + '}'.repeat(18)),
  ])
    expect(define(schema).valid).toBe(false);
});
test('nested constraints report paths without values', () => {
  const schema = {
    type: 'object',
    required: ['rows'],
    properties: {
      rows: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        uniqueItems: true,
        items: {
          oneOf: [
            { type: ['integer', 'null'], minimum: 1, exclusiveMaximum: 5 },
            { type: 'string', pattern: '^[a-z]+$', minLength: 2, maxLength: 3 },
          ],
        },
      },
    },
    additionalProperties: false,
  };
  expect(check(schema, { rows: [null, 'abc'] })).toEqual({ valid: true, errors: [] });
  for (const value of [
    {},
    { rows: [] },
    { rows: [1, 1] },
    { rows: [0, 5] },
    { rows: ['X'] },
    { rows: [1, 2, 3] },
    { rows: [2], extra: true },
  ])
    expect(check(schema, value).valid).toBe(false);
  const failure = check(schema, { rows: ['private'] });
  expect(failure.errors[0]?.path).toContain('rows');
  expect(JSON.stringify(failure)).not.toContain('private');
  expect(
    check(
      {
        additionalProperties: {
          allOf: [
            { anyOf: [{ enum: [1, 2] }, { const: 3 }] },
            { not: { const: 1 } },
            { exclusiveMinimum: 1, maximum: 3 },
          ],
        },
      },
      { a: 3, b: 2 },
    ).valid,
  ).toBe(true);
  expect(check({ oneOf: [{}, {}] }, 1).valid).toBe(false);
  expect(
    check({ uniqueItems: true }, [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ]).valid,
  ).toBe(false);
});
test('formats, canonical scopes and freshness boundary', () => {
  for (const [format, good, bad] of [
    ['date', '2024-02-29', '2023-02-29'],
    ['date-time', '2024-01-01T01:00:00Z', '2024-01-01'],
    ['uuid', crypto.randomUUID(), 'no'],
    ['uri', 'urn:test:1', '/relative'],
  ]) {
    expect(check({ format }, good).valid).toBe(true);
    expect(check({ format }, bad).valid).toBe(false);
  }
  expect(parseScopeKey('client:view:foo')).toEqual({
    kind: 'client',
    key: 'client:view:foo',
    entityId: null,
  });
  expect(parseScopeKey('entity:bad')).toBeNull();
  expect(computeFreshness('2020-01-01T00:00:00Z', '2021-01-01T00:00:00Z', Date.UTC(2021, 0))).toMatchObject({
    status: 'stale',
  });
});
test('definition bounds apply inside annotations and guard against repeated optional expressions', () => {
  for (const schema of [
    new Date(),
    { const: JSON.parse('['.repeat(40) + '0' + ']'.repeat(40)) },
    { pattern: 'a?'.repeat(40) + 'b' },
    { pattern: 'a{0,20}'.repeat(12) + 'b' },
  ])
    expect(define(schema).valid).toBe(false);
  expect(check({}, undefined).valid).toBe(false);
});
