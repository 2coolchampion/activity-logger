import { capability, component, onboardingFlows, safeStep } from './components.ts';
import { lookupAction } from './catalog.ts';
import { allowsEditor, expandChord, isReservedChord, parseSequence, sequencesConflict } from './chords.ts';
import { compileWhenBitset, WhenError } from './when.ts';
import { validateAgainstJsonSchema, validateJsonSchemaDefinition } from '../schema-validator.ts';
import {
  defaultVerifierSpecs,
  workspaceDtos,
  VerifierSpec,
  type WorkspaceTrait,
  type FeatureLesson,
  type KeyBinding,
  type JsonObject,
  type WorkspaceKind,
  type WorkspaceRecord,
} from './contracts.ts';

export interface Diagnostic {
  path: string;
  code: string;
  message: string;
  relatedPath?: string;
}
export interface Verification {
  valid: boolean;
  diagnostics: Diagnostic[];
}
function issue(path: string, code: string, message: string, relatedPath?: string): Diagnostic {
  return relatedPath ? { path, code, message, relatedPath } : { path, code, message };
}
function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function finish(...errors: Diagnostic[]): Verification {
  errors.sort(
    (a, b) =>
      compare(a.path, b.path) || compare(a.code, b.code) || compare(a.relatedPath ?? '', b.relatedPath ?? ''),
  );
  return { valid: errors.length === 0, diagnostics: errors.slice(0, 32) };
}

const encoder = new TextEncoder();
function unsafe(): never {
  throw new TypeError('Unsafe JSON input.');
}
// Inspect descriptors before reading values. Never invoke getters or toJSON on
// unvalidated objects. Count shared subtrees each time they would be serialized.
export function assertSafeJsonInput(input: unknown) {
  let remaining = 4096;
  let chars = 65536;
  function visit(value: unknown, depth: number) {
    if (depth > 16 || --remaining < 0) unsafe();
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return;
    if (typeof value === 'string') {
      if ((chars -= value.length) < 0) unsafe();
      return;
    }
    if (typeof value !== 'object') unsafe();
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) unsafe();
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining + Number(array) || (array && keys.length !== value.length + 1)) unsafe();
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || key === '__proto__' || key === 'prototype' || key === 'constructor')
        unsafe();
      if (
        (!array && (chars -= key.length) < 0) ||
        (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))
      )
        unsafe();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) unsafe();
      visit(descriptor.value, depth + 1);
    }
  }
  visit(input, 0);
  if (encoder.encode(JSON.stringify(input)).length > 65536) unsafe();
}
function safe(value: unknown) {
  try {
    assertSafeJsonInput(value);
    return true;
  } catch {
    return false;
  }
}

const schemaKeywords = new Set([
  'type',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'enum',
  'const',
]);
function propertyName(key: unknown) {
  return (
    typeof key === 'string' &&
    /^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) &&
    !['constructor', 'prototype'].includes(key)
  );
}
function allowedSchema(schema: JsonObject) {
  if (encoder.encode(JSON.stringify(schema)).length > 16384) return false;
  let nodes = 0;
  function check(s: unknown, depth: number): boolean {
    if (++nodes > 256 || depth > 8 || !s || typeof s !== 'object' || Array.isArray(s)) return false;
    for (const [key, value] of Object.entries(s)) {
      switch (key) {
        case 'properties':
          if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            !Object.entries(value).every(([k, v]) => propertyName(k) && check(v, depth + 1))
          )
            return false;
          break;
        case 'items':
          if (!check(value, depth + 1)) return false;
          break;
        case 'additionalProperties':
          if (value !== false) return false;
          break;
        case 'required':
          if (!Array.isArray(value) || !value.every(propertyName)) return false;
          break;
        default:
          if (!schemaKeywords.has(key)) return false;
      }
    }
    return true;
  }
  return check(schema, 0) && validateJsonSchemaDefinition(schema).valid;
}

function malformed(issues: readonly { path: readonly PropertyKey[] }[]) {
  return finish(
    ...issues.map(({ path }) => {
      // Only fixed DTO fields and numeric array indices are safe to report.
      const field =
        path[0] === 'schema'
          ? 'schema'
          : path
              .map((k) => (typeof k === 'number' ? '[' + k + ']' : '.' + String(k)))
              .join('')
              .replace(/^\./, '');
      return issue(field || '$', 'INVALID_SHAPE', 'Invalid workspace field.');
    }),
  );
}
const unsafeInput = () => finish(issue('$', 'UNSAFE_INPUT', 'Invalid or oversized JSON input.'));
const mandatory = new Map(Object.values(defaultVerifierSpecs).map((spec) => [spec.target, [...spec.rules]]));

function readVerifier(input: unknown): Verification | VerifierSpec {
  if (!safe(input)) return unsafeInput();
  const parsed = VerifierSpec.safeParse(input, { jitless: true });
  if (!parsed.success) return malformed(parsed.error.issues);
  const { schema, target, rules } = parsed.data;
  const required = mandatory.get(target)!;
  const errors: Diagnostic[] = [];
  if (required.length !== rules.length || !required.every((r) => rules.includes(r)))
    errors.push(issue('rules', 'INVALID_RULES', 'Provide each required rule exactly once.'));
  if (!allowedSchema(schema))
    errors.push(issue('schema', 'INVALID_SCHEMA', 'Invalid or unsupported verifier schema.'));
  return errors.length ? finish(...errors) : parsed.data;
}

export function verifyVerifierSpec(input: unknown): Verification {
  const result = readVerifier(input);
  return 'diagnostics' in result ? result : finish();
}

// JSON Schema required names can be supplied by the document. Only expose paths
// that are present in the already-validated, closed record.
function recordPath(path: string, data: unknown) {
  for (const part of path
    .slice(1)
    .split(/[.\[\]]/)
    .filter(Boolean)) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, part)) return '$';
    data = (data as Record<string, unknown>)[part];
  }
  return path.replace(/^\$\./, '');
}

type Expanded = { mac: string[]; other: string[] };
function checkOverlaps(keys: Expanded[], contexts: bigint[], errors: Diagnostic[]) {
  keys.forEach((key, i) => {
    if (!contexts[i]) return;
    for (let j = 0; j < i; j++) {
      const previous = keys[j];
      if (!previous || !contexts[j] || !(contexts[i]! & contexts[j]!)) continue;
      if (sequencesConflict(key.mac, previous.mac) || sequencesConflict(key.other, previous.other)) {
        errors.push(
          issue(
            'bindings[' + i + '].keys',
            'OVERLAP',
            'Shortcuts overlap in this context.',
            'bindings[' + j + '].keys',
          ),
        );
        break;
      }
    }
  });
}

export function verifyWorkspaceRecord(
  kind: WorkspaceTrait,
  input: unknown,
  verifier?: unknown,
): Verification {
  if (kind === '#verifier-spec') return verifyVerifierSpec(input);
  if (!safe(input)) return unsafeInput();
  if (typeof kind !== 'string' || !Object.hasOwn(workspaceDtos, kind))
    return finish(issue('$', 'UNKNOWN_KIND', 'Unknown workspace record.'));
  const parsed = workspaceDtos[kind].safeParse(input, { jitless: true });
  if (!parsed.success) return malformed(parsed.error.issues);
  const supplied = verifier === undefined ? defaultVerifierSpecs[kind] : verifier;
  const spec = readVerifier(supplied);
  if ('diagnostics' in spec) return spec;
  if (spec.target !== kind)
    return finish(issue('target', 'TARGET_MISMATCH', 'Verifier target does not match this record.'));
  const errors: Diagnostic[] = [];
  const result = validateAgainstJsonSchema(spec.schema, parsed.data);
  const failedPaths = new Set<string>();
  for (const error of result.errors) failedPaths.add(recordPath(error.path, parsed.data));
  for (const path of failedPaths) {
    errors.push(issue(path, 'SCHEMA_MISMATCH', 'Record violates the verifier schema.'));
  }
  return checkRules(kind, parsed.data, errors);
}

function checkActions(data: WorkspaceRecord, errors: Diagnostic[]) {
  function known(target: string, id: string, path: string) {
    const action = lookupAction(id);
    if (!action || !capability(target, action.id))
      errors.push(issue(path, 'UNKNOWN_ACTION', 'Choose an action registered for this component.'));
  }
  if ('actions' in data) data.actions.forEach((id, i) => known(data.componentId, id, 'actions[' + i + ']'));
  if ('steps' in data)
    data.steps.forEach((step, i) => known(step.target, step.action, 'steps[' + i + '].action'));
  const ids = new Set<string>();
  if ('bindings' in data)
    data.bindings.forEach((binding, i) => {
      const path = 'bindings[' + i + ']';
      if (ids.has(binding.id)) errors.push(issue(path + '.id', 'DUPLICATE_ID', 'Use a unique binding ID.'));
      ids.add(binding.id);
      const action = lookupAction(binding.action);
      if (!action || action.reserved)
        errors.push(issue(path + '.action', 'UNKNOWN_ACTION', 'Choose an editable action.'));
    });
}
function checkComponents(data: WorkspaceRecord, errors: Diagnostic[]) {
  if ('componentId' in data) {
    const definition = component(data.componentId);
    if (!definition) errors.push(issue('componentId', 'UNKNOWN_COMPONENT', 'Choose a registered component.'));
    const seen = new Set<string>();
    data.states.forEach(({ id }, i) => {
      if (!definition?.states.includes(id) || seen.has(id))
        errors.push(issue('states[' + i + '].id', 'INVALID_STATE', 'Choose a unique registered state.'));
      seen.add(id);
    });
    if (new Set(data.actions).size !== data.actions.length)
      errors.push(issue('actions', 'DUPLICATE_ACTION', 'Actions must be unique.'));
  }
  if ('components' in data) {
    data.components.forEach((id, i) => {
      if (!component(id))
        errors.push(issue('components[' + i + ']', 'UNKNOWN_COMPONENT', 'Choose a registered component.'));
    });
    const targets = new Set(data.steps.map((step) => step.target));
    if (targets.size !== data.components.length || data.components.some((id) => !targets.delete(id)))
      errors.push(issue('components', 'TARGET_MISMATCH', 'List each step target exactly once.'));
  }
}
function checkFixture(data: FeatureLesson, errors: Diagnostic[]) {
  if (data.fixture === 'live') {
    if (
      data.kind !== 'onboarding' ||
      data.defaultMode !== 'active' ||
      !onboardingFlows.some((id) => id === data.flow)
    )
      errors.push(
        issue('fixture', 'INVALID_FIXTURE', 'Live lessons require a registered active onboarding flow.'),
      );
  } else if (
    data.kind === 'onboarding' ||
    data.components.some((id) => component(id)?.fixtures?.includes(data.fixture) === false)
  )
    errors.push(issue('fixture', 'INVALID_FIXTURE', 'Choose a compatible fixture.'));
}
function checkSteps(data: FeatureLesson, errors: Diagnostic[]) {
  data.steps.forEach((step, i) => {
    const entry = lookupAction(step.action);
    if (!entry || !safeStep(step, entry.id) || (data.fixture === 'live' && step.fill !== undefined))
      errors.push(issue('steps[' + i + ']', 'UNSAFE_STEP', 'Unsupported lesson step.'));
  });
}
function checkChords(bindings: KeyBinding[], errors: Diagnostic[]) {
  const keys: Expanded[] = [];
  bindings.forEach((binding, i) => {
    const path = 'bindings[' + i + '].keys';
    try {
      const strokes = parseSequence(binding.keys);
      const mac = strokes.map((k) => expandChord(k, 'mac'));
      const other = strokes.map((k) => expandChord(k, 'other'));
      if ([...mac, ...other].some(isReservedChord))
        errors.push(issue(path, 'RESERVED_CHORD', 'Choose a non-reserved shortcut.'));
      else keys[i] = { mac, other };
    } catch {
      errors.push(issue(path, 'INVALID_CHORD', 'Invalid shortcut.'));
    }
  });

  return keys;
}
function checkContexts(bindings: KeyBinding[], keys: Expanded[], errors: Diagnostic[]) {
  const contexts: bigint[] = [];
  const masks = new Map<string, bigint>();
  function mask(source: string) {
    if (!masks.has(source)) masks.set(source, compileWhenBitset(source));
    return masks.get(source)!;
  }

  bindings.forEach((binding, i) => {
    const path = 'bindings[' + i + '].when';
    try {
      const condition = mask(binding.when);
      const action = lookupAction(binding.action);
      if (!action || action.reserved) return;
      let active = condition & mask(action.guard);
      if (keys[i] && !allowsEditor(action.id, keys[i].mac)) active &= mask('!editorFocused');
      contexts[i] = active;
      if (!contexts[i]) errors.push(issue(path, 'UNSATISFIABLE', 'Shortcut cannot run in this context.'));
    } catch (e) {
      errors.push(
        issue(path, e instanceof WhenError ? e.code : 'INVALID_WHEN', 'Invalid context expression.'),
      );
    }
  });

  return contexts;
}
function checkRules(kind: WorkspaceKind, data: WorkspaceRecord, errors: Diagnostic[]) {
  const bindings = 'bindings' in data ? data.bindings : [];
  let keys: Expanded[] = [];
  let contexts: bigint[] = [];
  // The supplied set was checked for equality above. Use trusted order so
  // noOverlap always sees the normalized chords and narrowed predicates.
  for (const rule of mandatory.get(kind)!) {
    switch (rule) {
      case 'knownAction':
        checkActions(data, errors);
        break;
      case 'validChord':
        keys = checkChords(bindings, errors);
        break;
      case 'validWhen':
        contexts = checkContexts(bindings, keys, errors);
        break;
      case 'noOverlap':
        checkOverlaps(keys, contexts, errors);
        break;
      case 'validGoal':
        if (!('title' in data) || !data.title.trim())
          errors.push(issue('title', 'INVALID_TITLE', 'A title is required.'));
        break;

      case 'knownComponent':
        checkComponents(data, errors);
        break;
      case 'knownFixture':
        if ('fixture' in data) checkFixture(data, errors);
        break;
      case 'safeSteps':
        if ('steps' in data) checkSteps(data, errors);
        break;
      default:
        rule satisfies never;
    }
  }
  return finish(...errors);
}
