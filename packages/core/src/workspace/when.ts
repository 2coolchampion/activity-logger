import {
  contextKeys,
  possibleContext,
  type BooleanKey,
  type PaletteMode,
  type KeyContext,
} from './catalog.ts';

export type When =
  | { op: 'always' }
  | { op: 'key'; key: BooleanKey }
  | { op: '==' | '!='; value: PaletteMode }
  | { op: '!'; arg: When }
  | { op: '&&' | '||'; left: When; right: When };

export class WhenError extends SyntaxError {
  readonly code: 'UNKNOWN_CONTEXT' | 'INVALID_WHEN';
  constructor(code: WhenError['code'] = 'INVALID_WHEN') {
    super('Invalid context expression.');
    this.code = code;
  }
}

export function parseWhen(source: string): When {
  if (typeof source !== 'string' || source.length > 256) throw new WhenError();
  const lexer = /\s+|&&|\|\||==|!=|[!()]|[a-zA-Z][a-zA-Z0-9]*|'[a-zA-Z]+'/y;
  const tokens: string[] = [];
  while (lexer.lastIndex < source.length) {
    const token = lexer.exec(source)?.[0];
    if (!token) throw new WhenError();
    if (token.trim() && tokens.push(token) > 64) throw new WhenError();
  }
  if (!tokens.length) return { op: 'always' };
  let pos = 0;
  function eat(token: string) {
    if (tokens[pos] !== token) return false;
    pos++;
    return true;
  }
  function unary(depth: number): When {
    if (depth > 8) throw new WhenError();
    if (eat('!')) return { op: '!', arg: unary(depth + 1) };
    if (eat('(')) {
      const nested = or(depth + 1);
      if (!eat(')')) throw new WhenError();
      return nested;
    }
    const name = tokens[pos++];
    if (name === 'paletteMode') {
      const op = tokens[pos++];
      const literal = tokens[pos++];
      const value = contextKeys.paletteMode.find((mode) => literal === "'" + mode + "'");
      if (!value || (op !== '==' && op !== '!=')) throw new WhenError();
      return { op, value };
    }
    const key = contextKeys.boolean.find((k) => k === name);
    if (!key) throw new WhenError(name && /^[a-z]/i.test(name) ? 'UNKNOWN_CONTEXT' : 'INVALID_WHEN');
    return { op: 'key', key };
  }
  function and(depth: number): When {
    let left = unary(depth);
    while (eat('&&')) left = { op: '&&', left, right: unary(depth) };
    return left;
  }
  function or(depth: number): When {
    let left = and(depth);
    while (eat('||')) left = { op: '||', left, right: and(depth) };
    return left;
  }
  const result = or(0);
  if (pos !== tokens.length) throw new WhenError();
  return result;
}

export function evaluateWhen(ast: When, context: KeyContext): boolean {
  switch (ast.op) {
    case 'always':
      return true;
    case 'key':
      return context[ast.key];
    case '==':
      return context.paletteMode === ast.value;
    case '!=':
      return context.paletteMode !== ast.value;
    case '!':
      return !evaluateWhen(ast.arg, context);
    case '&&':
      return evaluateWhen(ast.left, context) && evaluateWhen(ast.right, context);
    case '||':
      return evaluateWhen(ast.left, context) || evaluateWhen(ast.right, context);
  }
}

// Assign one bit to each feasible context once. Compiling an expression then
// costs one bitwise operation per operator, independent of the binding count.
function buildMasks() {
  const { boolean: keys, paletteMode: modes } = contextKeys;
  const masks = Object.fromEntries([...keys, ...modes].map((k) => [k, 0n])) as Record<
    BooleanKey | PaletteMode,
    bigint
  >;
  let all = 0n;
  let bit = 1n;
  for (let i = 0; i < 2 ** keys.length; i++) {
    const flags = Object.fromEntries(keys.map((k, j) => [k, !!(i & (1 << j))])) as Record<
      BooleanKey,
      boolean
    >;
    for (const paletteMode of modes) {
      if (!possibleContext({ ...flags, paletteMode })) continue;
      for (const key of keys) if (flags[key]) masks[key] |= bit;
      masks[paletteMode] |= bit;
      all |= bit;
      bit <<= 1n;
    }
  }
  return { ...masks, all };
}
let table: ReturnType<typeof buildMasks> | undefined;
export function compileWhenBitset(expression: string | When): bigint {
  const ast = typeof expression === 'string' ? parseWhen(expression) : expression;
  const masks = (table ??= buildMasks());
  switch (ast.op) {
    case 'always':
      return masks.all;
    case 'key':
      return masks[ast.key];
    case '==':
      return masks[ast.value];
    case '!=':
      return masks.all ^ masks[ast.value];
    case '!':
      return masks.all ^ compileWhenBitset(ast.arg);
    case '&&':
      return compileWhenBitset(ast.left) & compileWhenBitset(ast.right);
    case '||':
      return compileWhenBitset(ast.left) | compileWhenBitset(ast.right);
  }
}
