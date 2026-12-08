/** Bounded interpreter for the published Roam tiered_expr subset. No executable source is generated. */
import { exactDecimal } from './spend/Money';

const VARIABLES = ['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h', 'ai'] as const;
export type BillingVariable = typeof VARIABLES[number];
export type Coefficients = Partial<Record<BillingVariable, string>>;
export interface TokenTier { minLen: number; coefficients: Coefficients }
type Decimal = { digits: bigint; scale: number };
type Linear = { constant: Decimal; terms: Partial<Record<BillingVariable, Decimal>> };
type Condition = { length: boolean; test: (len: number, params: Record<string, string>) => boolean };
type Branch = { kind: 'token'; coefficients: Coefficients } | { kind: 'image'; fixed: string };
type Tree = { kind: 'leaf'; value: Branch } | { kind: 'choice'; condition: Condition; yes: Tree; no: Tree };
const ZERO: Decimal = { digits: 0n, scale: 0 };
const ONE: Decimal = { digits: 1n, scale: 0 };
function fail(): never { throw new Error('Unsupported billing expression'); }
function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { digits: a.digits * 10n ** BigInt(scale - a.scale) + b.digits * 10n ** BigInt(scale - b.scale), scale };
}
function multiply(a: Decimal, b: Decimal): Decimal {
  return { digits: a.digits * b.digits, scale: a.scale + b.scale };
}
function decimalText(d: Decimal): string {
  // Bound decimal magnitude and precision before handing coefficients to either consumer.
  if (d.scale > 100 || d.digits > 1_000_000_000_000n * 10n ** BigInt(d.scale)) fail();
  const digits = d.digits.toString().padStart(d.scale + 1, '0');
  return d.scale ? `${digits.slice(0, -d.scale)}.${digits.slice(-d.scale)}` : digits;
}
function sum(a: Linear, b: Linear): Linear {
  const terms: Linear['terms'] = {};
  for (const v of VARIABLES) if (a.terms[v] || b.terms[v]) terms[v] = add(a.terms[v] ?? ZERO, b.terms[v] ?? ZERO);
  return { constant: add(a.constant, b.constant), terms };
}
function product(a: Linear, b: Linear): Linear {
  if (Object.keys(a.terms).length && Object.keys(b.terms).length) return fail();
  const terms: Linear['terms'] = {};
  for (const v of VARIABLES) {
    if (a.terms[v]) terms[v] = multiply(a.terms[v]!, b.constant);
    if (b.terms[v]) terms[v] = multiply(b.terms[v]!, a.constant);
  }
  return { constant: multiply(a.constant, b.constant), terms };
}

class Parser {
  private at = 0;
  private depth = 0;
  private readonly tokens: string[] = [];
  readonly boundaries = new Set([0]);
  constructor(source: string) {
    if (source.length > 4096) fail();
    const lexer = /\s+|\d+(?:\.\d+)?|[A-Za-z_][A-Za-z_0-9]*|"[^"\\\r\n]*"|<=|>=|==|!=|\|\||[+*(),?:<>]/y;
    for (let pos = 0; pos < source.length;) {
      lexer.lastIndex = pos;
      const match = lexer.exec(source);
      if (!match) fail();
      pos = lexer.lastIndex;
      if (!/^\s/.test(match[0])) this.tokens.push(match[0]);
      if (this.tokens.length > 512) fail();
    }
  }
  private peek(): string { return this.tokens[this.at] ?? ''; }
  private take(): string { return this.tokens[this.at++] ?? fail(); }
  private expect(value: string): void { if (this.take() !== value) fail(); }
  private accept(value: string): boolean { if (this.peek() !== value) return false; this.at++; return true; }
  private nested<T>(fn: () => T): T {
    if (++this.depth > 32) fail();
    try { return fn(); } finally { this.depth--; }
  }
  private string(): string { const t = this.take(); return t.startsWith('"') ? t.slice(1, -1) : fail(); }
  private number(): Decimal {
    const t = this.take();
    if (t.length > 24 || !/^\d+(?:\.\d+)?$/.test(t)) fail();
    return exactDecimal(t) ?? fail();
  }
  private atom(): Linear {
    if (this.accept('(')) {
      const value = this.nested(() => this.linear()); this.expect(')'); return value;
    }
    const v = this.peek() as BillingVariable;
    if (VARIABLES.includes(v)) { this.take(); return { constant: ZERO, terms: { [v]: ONE } }; }
    return { constant: this.number(), terms: {} };
  }
  private term(): Linear {
    let value = this.atom();
    while (this.accept('*')) value = product(value, this.atom());
    return value;
  }
  private linear(): Linear {
    let value = this.term();
    while (this.accept('+')) value = sum(value, this.term());
    return value;
  }
  private predicate(): Condition {
    if (this.accept('(')) {
      const condition = this.nested(() => this.condition()); this.expect(')'); return condition;
    }
    if (this.accept('has')) {
      this.expect('('); this.expect('param'); this.expect('('); const name = this.string();
      this.expect(')'); this.expect(','); const needle = this.string(); this.expect(')');
      return { length: false, test: (_len, params) => (Object.hasOwn(params, name) ? params[name] : '').includes(needle) };
    }
    this.expect('len');
    const op = this.take();
    const threshold = Number(decimalText(this.number()));
    if (!Number.isSafeInteger(threshold) || threshold >= Number.MAX_SAFE_INTEGER) fail();
    this.boundaries.add(threshold); this.boundaries.add(threshold + 1);
    switch (op) {
      case '<': return { length: true, test: len => len < threshold };
      case '<=': return { length: true, test: len => len <= threshold };
      case '>': return { length: true, test: len => len > threshold };
      case '>=': return { length: true, test: len => len >= threshold };
      case '==': return { length: true, test: len => len === threshold };
      case '!=': return { length: true, test: len => len !== threshold };
      default: return fail();
    }
  }
  private condition(): Condition {
    let left = this.predicate();
    while (this.accept('||')) {
      const a = left; const b = this.predicate();
      if (a.length !== b.length) fail();
      left = { length: a.length, test: (len, params) => a.test(len, params) || b.test(len, params) };
    }
    return left;
  }
  private branch(): Tree {
    if (this.accept('tier')) {
      this.expect('('); this.string(); this.expect(',');
      if (this.accept('fixed')) {
        this.expect('('); const fixed = decimalText(this.number()); this.expect(')'); this.expect(')');
        this.expect('*'); this.expect('image_count');
        return { kind: 'leaf', value: { kind: 'image', fixed } };
      }
      const linear = this.linear(); this.expect(')');
      if (linear.constant.digits !== 0n || !linear.terms.p || !linear.terms.c) fail();
      const coefficients: Coefficients = {};
      for (const v of VARIABLES) if (linear.terms[v]) coefficients[v] = decimalText(linear.terms[v]!);
      return { kind: 'leaf', value: { kind: 'token', coefficients } };
    }
    // A parenthesis may group a condition or a whole conditional. Try the condition first.
    const start = this.at;
    let condition: Condition;
    try { condition = this.condition(); } catch {
      this.at = start;
      this.expect('('); const tree = this.nested(() => this.branch()); this.expect(')'); return tree;
    }
    this.expect('?'); const yes = this.nested(() => this.branch());
    this.expect(':'); const no = this.nested(() => this.branch());
    return { kind: 'choice', condition, yes, no };
  }
  parse(): Tree { const tree = this.branch(); if (this.peek()) fail(); return tree; }
}
function kind(tree: Tree): Branch['kind'] {
  if (tree.kind === 'leaf') return tree.value.kind;
  const a = kind(tree.yes); const b = kind(tree.no);
  if (a !== b || tree.condition.length !== (a === 'token')) fail();
  return a;
}
function select(tree: Tree, len: number, params: Record<string, string>): Branch {
  return tree.kind === 'leaf' ? tree.value : select(tree.condition.test(len, params) ? tree.yes : tree.no, len, params);
}
export type BillingExpression = { kind: 'token'; tiers: TokenTier[] } | { kind: 'image'; cost: (params: Record<string, string>, imageCount: number) => number };
/** Unknown syntax anywhere (even a currently unselected branch) invalidates the entire model. */
export function parseBillingExpression(source: unknown): BillingExpression | undefined {
  if (typeof source !== 'string') return undefined;
  try {
    const parser = new Parser(source); const tree = parser.parse();
    if (kind(tree) === 'image') return { kind: 'image', cost: (params, count) => {
      const selected = select(tree, 0, params);
      return selected.kind === 'image' ? Number(selected.fixed) * count : fail();
    } };
    const tiers: TokenTier[] = [];
    for (const minLen of [...parser.boundaries].sort((a, b) => a - b)) {
      const selected = select(tree, minLen, {});
      if (selected.kind !== 'token') fail();
      if (JSON.stringify(tiers[tiers.length - 1]?.coefficients) !== JSON.stringify(selected.coefficients)) {
        tiers.push({ minLen, coefficients: selected.coefficients });
      }
    }
    return { kind: 'token', tiers };
  } catch { return undefined; }
}
