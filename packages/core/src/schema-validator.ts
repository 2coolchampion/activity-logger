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

type Predicate = (char: string) => boolean;
type State =
  | { kind: 'accept' }
  | { kind: 'char'; test: Predicate; next: number }
  | { kind: 'split'; other: number; next: number }
  | { kind: '^' | '$' | 'empty'; next: number };

// A fragment builds backwards from its continuation, returning its entry state.
// Repeating a fragment builds fresh states, subject to the same global budget.
type Fragment = (next: number) => number;
function compilePattern(pattern: string): Predicate | undefined {
  if (pattern.length > 128) return;
  const tokens = [...pattern];
  let pos = 0;
  const peek = () => tokens[pos];
  function take() {
    const token = tokens[pos++];
    if (token === undefined) throw new SyntaxError();
    return token;
  }
  function eat(token: string) {
    if (peek() !== token) return false;
    pos++;
    return true;
  }
  const states: State[] = [{ kind: 'accept' }];
  function emit(state: State) {
    if (states.length >= 256) throw new SyntaxError();
    return states.push(state) - 1;
  }

  function character(inClass: boolean): string | Predicate {
    if (!eat('\\')) return take();
    const c = take();
    switch (c) {
      case 'd':
        return (x) => /\d/.test(x);
      case 'D':
        return (x) => /\D/.test(x);
      case 'w':
        return (x) => /\w/.test(x);
      case 'W':
        return (x) => /\W/.test(x);
      case 's':
        return (x) => /\s/.test(x);
      case 'S':
        return (x) => /\S/.test(x);
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'f':
        return '\f';
      case 'v':
        return '\v';
      case 'x':
      case 'u': {
        const hex = tokens.slice(pos, pos + (c === 'x' ? 2 : 4)).join('');
        if (!/^[\da-f]+$/i.test(hex) || hex.length !== (c === 'x' ? 2 : 4)) throw new SyntaxError();
        pos += hex.length;
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        if ('^$\\.*+?()[]{}|/'.includes(c) || (inClass && c === '-')) return c;
        throw new SyntaxError();
    }
  }
  function predicate(value: string | Predicate): Predicate {
    return typeof value === 'string' ? (c) => c === value : value;
  }
  function charClass(): Predicate {
    const negate = eat('^');
    const tests: Predicate[] = [];
    while (!eat(']')) {
      const first = character(true);
      if (peek() !== '-' || tokens[pos + 1] === ']') {
        tests.push(predicate(first));
        continue;
      }
      pos++;
      const last = character(true);
      if (typeof first !== 'string' || typeof last !== 'string') throw new SyntaxError();
      const lo = first.codePointAt(0)!;
      const hi = last.codePointAt(0)!;
      if (lo > hi) throw new SyntaxError();
      tests.push((c) => c.codePointAt(0)! >= lo && c.codePointAt(0)! <= hi);
    }
    return (c) => tests.some((test) => test(c)) !== negate;
  }
  function atom(): Fragment {
    if (eat('(')) {
      if (eat('?') && !eat(':')) throw new SyntaxError();
      const inner = expression();
      if (!eat(')')) throw new SyntaxError();
      return inner;
    }
    if ('*+?{}]'.includes(peek()!)) throw new SyntaxError();
    const test: Predicate = eat('.')
      ? (c) => /./u.test(c)
      : eat('[')
        ? charClass()
        : predicate(character(false));
    return (next) => emit({ kind: 'char', test, next });
  }
  function count() {
    let digits = '';
    while (/\d/.test(peek() ?? '')) digits += take();
    if (!digits || Number(digits) > 255) throw new SyntaxError();
    return Number(digits);
  }
  function term(): Fragment {
    if (peek() === '^' || peek() === '$') {
      const kind = take() as '^' | '$';
      return (next) => emit({ kind, next });
    }
    const build = atom();
    let min = 0;
    let max = Infinity;
    if (eat('{')) {
      min = count();
      max = eat(',') ? (peek() === '}' ? Infinity : count()) : min;
      if (!eat('}') || max < min) throw new SyntaxError();
    } else if (eat('+')) min = 1;
    else if (eat('?')) max = 1;
    else if (!eat('*')) return build;
    eat('?'); // Greediness does not affect boolean matching.
    return (next) => {
      if (max === 0) return emit({ kind: 'empty', next });
      let required = min;
      if (max === Infinity) {
        const loop = { kind: 'split' as const, next, other: 0 };
        const split = emit(loop);
        loop.other = build(split);
        next = required > 0 ? loop.other : split;
        required--;
      } else {
        for (let i = min; i < max; i++) next = emit({ kind: 'split', next, other: build(next) });
      }
      for (let i = 0; i < required; i++) next = build(next);
      return next;
    };
  }
  function sequence(): Fragment {
    const terms: Fragment[] = [];
    while (peek() !== undefined && peek() !== ')' && peek() !== '|') terms.push(term());
    terms.reverse();
    return (next) => {
      if (!terms.length) return emit({ kind: 'empty', next });
      for (const build of terms) next = build(next);
      return next;
    };
  }
  function expression(): Fragment {
    const alternatives = [sequence()];
    while (eat('|')) alternatives.push(sequence());
    return (next) => {
      let start = alternatives[0]!(next);
      for (let i = 1; i < alternatives.length; i++)
        start = emit({ kind: 'split', next: start, other: alternatives[i]!(next) });
      return start;
    };
  }
  try {
    const start = expression()(0);
    if (pos !== tokens.length) return;
    return (text) => matchesPattern(states, start, text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return;
  }
}

// Start a search at every code point. All starts share one frontier, so each
// state runs at most once per position, even for nested nullable repetitions.
function matchesPattern(states: State[], start: number, text: string) {
  const seen = new Uint32Array(states.length);
  let pending: number[] = [];
  let next: number[] = [];
  let offset = 0;
  while (true) {
    const char = offset < text.length ? String.fromCodePoint(text.codePointAt(offset)!) : '';
    pending.push(start);
    while (pending.length) {
      const id = pending.pop()!;
      if (seen[id] === offset + 1) continue;
      seen[id] = offset + 1;
      const state = states[id]!;
      switch (state.kind) {
        case 'accept':
          return true;
        case 'char':
          if (char && state.test(char)) next.push(state.next);
          break;
        case 'split':
          pending.push(state.next, state.other);
          break;
        case 'empty':
          pending.push(state.next);
          break;
        case '^':
          if (!offset) pending.push(state.next);
          break;
        case '$':
          if (!char) pending.push(state.next);
          break;
      }
    }
    if (!char) return false;
    offset += char.length;
    [pending, next] = [next, pending];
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
  return inspectDefinition(schema, new Map());
}

function inspectDefinition(schema: unknown, patterns: Map<string, Predicate>): Result {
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
          if (typeof v === 'string') {
            const match = patterns.get(v) ?? compilePattern(v);
            if (match) patterns.set(v, match);
            ok = !!match;
          }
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
  const patterns = new Map<string, Predicate>();
  const definition = inspectDefinition(schema, patterns);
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
      if (s.pattern !== undefined && !patterns.get(s.pattern)!(v)) fail('pattern');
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
