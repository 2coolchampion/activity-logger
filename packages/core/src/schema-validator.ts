type Issue = { path: string; message: string };
type Result = { valid: true; errors: [] } | { valid: false; errors: Issue[] };
type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const types = ['null', 'boolean', 'object', 'array', 'number', 'integer', 'string'];
const formats = ['date-time', 'date', 'uuid', 'uri'];
function result(errors: Issue[]): Result {
  return errors.length ? { valid: false, errors } : { valid: true, errors: [] };
}
function fingerprint(v: unknown): string {
  return JSON.stringify(v, (_, item) =>
    object(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((k) => [k, item[k]]),
        )
      : item,
  );
}
function unique(items: unknown[]) {
  return new Set(items.map(fingerprint)).size === items.length;
}

// Restrict dynamic patterns to simple repetitions. No backreferences,
// lookarounds, repeated groups or chains of ambiguous unbounded quantifiers.
function safePattern(pattern: string) {
  if (pattern.length > 256 || /\\[1-9]|\\k<|\(\?[^:]|\)[+*?{]/.test(pattern)) return false;
  const atoms = pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, '_').replaceAll('(?:', '(');
  if ((atoms.match(/[+*]|\{\d+,\}/g) ?? []).length > 1) return false;
  // Bound the number of backtracking choices even for finite quantifiers.
  let choices = 1;
  for (const [token, min, max] of atoms.matchAll(/[?|]|\{(\d+)(?:,(\d+))?\}/g)) {
    if (token === '?' || token === '|') choices *= 2;
    else {
      if (Number(min) > 1024 || Number(max) > 1024) return false;
      if (max) choices *= Number(max) - Number(min) + 1;
    }
    if (choices > 1024) return false;
  }
  try {
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

function isJson(value: unknown, remaining: number): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  if (remaining <= 0) return false;
  if (Array.isArray(value)) {
    for (const item of value) if (!isJson(item, remaining - 1)) return false;
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.values(value).every((item) => isJson(item, remaining - 1))
  );
}

export function validateJsonSchemaDefinition(schema: unknown): Result {
  const invalid = result([{ path: '$', message: 'Invalid or oversized JSON Schema' }]);
  if (
    !object(schema) ||
    !isJson(schema, 16) ||
    new TextEncoder().encode(JSON.stringify(schema)).length > 65536
  )
    return invalid;
  const errors: Issue[] = [];
  function inspect(value: unknown, path: string, depth: number): boolean {
    if (depth > 16 || !object(value)) return false;
    const child = (v: unknown) => inspect(v, path, depth + 1);
    for (const [key, v] of Object.entries(value)) {
      let ok = false;
      switch (key) {
        case 'type': {
          const list = Array.isArray(v) ? v : [v];
          ok = list.length > 0 && unique(list) && list.every((t) => types.includes(t));
          break;
        }
        case 'properties':
          ok = object(v) && Object.entries(v).every(([k, s]) => inspect(s, path + '.' + k, depth + 1));
          break;
        case 'required':
          ok = Array.isArray(v) && unique(v) && v.every((x) => typeof x === 'string');
          break;
        case 'additionalProperties':
          ok = typeof v === 'boolean' || child(v);
          break;
        case 'items':
        case 'not':
          ok = child(v);
          break;
        case 'anyOf':
        case 'oneOf':
        case 'allOf':
          ok = Array.isArray(v) && v.length > 0 && v.every(child);
          break;
        case 'minItems':
        case 'maxItems':
        case 'minLength':
        case 'maxLength':
          ok = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
          break;
        case 'minimum':
        case 'maximum':
        case 'exclusiveMinimum':
        case 'exclusiveMaximum':
          ok = Number.isFinite(v);
          break;
        case 'uniqueItems':
        case 'deprecated':
        case 'readOnly':
        case 'writeOnly':
          ok = typeof v === 'boolean';
          break;
        case 'enum':
          ok = Array.isArray(v) && v.length > 0 && unique(v);
          break;
        case 'const':
        case 'default':
          ok = true;
          break;
        case 'pattern':
          ok = typeof v === 'string' && safePattern(v);
          break;
        case 'format':
          ok = typeof v === 'string' && formats.includes(v);
          break;
        case 'examples':
          ok = Array.isArray(v);
          break;
        case 'title':
        case 'description':
        case '$schema':
        case '$id':
        case '$comment':
          ok = typeof v === 'string';
          break;
      }
      if (!ok) {
        errors.push({ path: path + '.' + key, message: 'Invalid or unsupported keyword' });
        return false;
      }
    }
    return true;
  }
  inspect(schema, '$', 0);
  return result(errors);
}

function formatted(format: string, text: string) {
  if (format === 'uuid') return /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(text);
  if (format === 'uri') return !/[\s\\]|%(?![\da-f]{2})/i.test(text) && URL.canParse(text);
  const date = text.slice(0, 10);
  if (
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    return false;
  return format === 'date'
    ? date === text
    : /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(
        text.slice(10),
      );
}

interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  not?: Schema;
}

export function validateAgainstJsonSchema(schema: unknown, data: unknown): Result {
  const definition = validateJsonSchemaDefinition(schema);
  if (!definition.valid) return definition;
  if (!isJson(data, 256)) return result([{ path: '$', message: 'Invalid JSON value' }]);
  function visit(s: Schema, v: unknown, path: string, errors: Issue[]): boolean {
    const start = errors.length;
    const fail = (keyword: string) => errors.push({ path, message: 'Failed ' + keyword + ' constraint' });
    const matches = (branch: Schema) => visit(branch, v, path, []);
    const kind = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (
      s.type &&
      !(Array.isArray(s.type) ? s.type : [s.type]).some(
        (t) => t === kind || (t === 'integer' && Number.isInteger(v)),
      )
    )
      fail('type');
    if (s.enum) {
      const actual = fingerprint(v);
      if (!s.enum.some((item) => fingerprint(item) === actual)) fail('enum');
    }
    if (Object.hasOwn(s, 'const') && fingerprint(s.const) !== fingerprint(v)) fail('const');
    if (s.anyOf && !s.anyOf.some(matches)) fail('anyOf');
    if (s.oneOf && s.oneOf.filter(matches).length !== 1) fail('oneOf');
    if (s.allOf && !s.allOf.every(matches)) fail('allOf');
    if (s.not && matches(s.not)) fail('not');
    if (typeof v === 'number') {
      if (
        !Number.isFinite(v) ||
        v < (s.minimum ?? -Infinity) ||
        v > (s.maximum ?? Infinity) ||
        v <= (s.exclusiveMinimum ?? -Infinity) ||
        v >= (s.exclusiveMaximum ?? Infinity)
      )
        fail('number range');
    }
    if (typeof v === 'string') {
      const n = [...v].length;
      if (n < (s.minLength ?? 0) || n > (s.maxLength ?? Infinity)) fail('length');
      if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(v)) fail('pattern');
      if (s.format && !formatted(s.format, v)) fail('format');
    }
    if (Array.isArray(v)) {
      if (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? Infinity)) fail('item count');
      if (s.uniqueItems && !unique(v)) fail('uniqueItems');
      if (s.items) for (const [i, item] of v.entries()) visit(s.items, item, path + '[' + i + ']', errors);
    }
    if (object(v)) {
      for (const key of s.required ?? [])
        if (!Object.hasOwn(v, key))
          errors.push({ path: path + '.' + key, message: 'Required property missing' });
      for (const [key, item] of Object.entries(v)) {
        const child =
          s.properties && Object.hasOwn(s.properties, key) ? s.properties[key] : s.additionalProperties;
        if (child === false) fail('additionalProperties');
        else if (child && child !== true) visit(child, item, path + '.' + key, errors);
      }
    }
    return start === errors.length;
  }
  const errors: Issue[] = [];
  visit(schema as Schema, data, '$', errors);
  return result(errors);
}
