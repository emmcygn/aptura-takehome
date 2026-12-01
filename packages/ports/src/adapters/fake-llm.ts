import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import type { z } from 'zod';
import type { LlmPort } from '../llm.js';
import { SeededRng } from './seeded.js';

/** The slice of a zod 4 definition this walker reads. */
interface Def {
  type: string;
  [key: string]: unknown;
}

interface Check {
  check: string;
  [key: string]: unknown;
}

const WORDS = [
  'alpha',
  'bridge',
  'cobalt',
  'delta',
  'ember',
  'falcon',
  'garnet',
  'harbor',
  'indigo',
  'juniper',
  'kestrel',
  'lantern',
  'meadow',
  'nectar',
  'orchid',
  'pioneer',
];

const MAX_DEPTH = 32;
/** Past this depth optional things are omitted and arrays are kept minimal. */
const SOFT_DEPTH = 4;

function defOf(schema: unknown): Def {
  const inner = (schema as { _zod?: { def?: Def } })._zod?.def;
  if (inner === undefined) throw new Error('fake llm: value is not a zod schema');
  return inner;
}

function checksOf(def: Def): Check[] {
  const list = def.checks;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c: unknown) => {
    const d = (c as { _zod?: { def?: Check } })._zod?.def;
    return d === undefined ? [] : [d];
  });
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

class Generator {
  constructor(private readonly rng: SeededRng) {}

  walk(schema: unknown, depth: number): unknown {
    if (depth > MAX_DEPTH) {
      throw new Error('fake llm: schema recursion is too deep to generate');
    }
    const def = defOf(schema);
    const r = this.rng;
    switch (def.type) {
      case 'string':
        return this.string(def);
      case 'number':
        return this.number(def);
      case 'int':
        return this.number({ ...def, format: 'safeint' });
      case 'bigint':
        return BigInt(r.int(0, 1000));
      case 'boolean':
        return r.next() < 0.5;
      case 'date':
        return new Date(Date.UTC(2024, 0, 1) + r.int(0, 800) * 86_400_000);
      case 'null':
        return null;
      case 'undefined':
      case 'void':
        return undefined;
      case 'nan':
        return Number.NaN;
      case 'any':
      case 'unknown':
        return this.word();
      case 'literal':
        return r.pick(def.values as unknown[]);
      case 'enum':
        return r.pick(Object.values(def.entries as Record<string, unknown>));
      case 'array':
        return this.array(def, depth);
      case 'object':
        return this.object(def, depth);
      case 'optional':
        return depth >= SOFT_DEPTH || r.next() < 0.25
          ? undefined
          : this.walk(def.innerType, depth + 1);
      case 'nullable':
        return depth >= SOFT_DEPTH || r.next() < 0.2 ? null : this.walk(def.innerType, depth + 1);
      case 'nonoptional':
      case 'readonly':
      case 'default':
      case 'prefault':
      case 'catch':
        return this.walk(def.innerType, depth);
      case 'union': {
        const options = def.options as unknown[];
        // Deep down, take the first option: the simplest, least recursive one.
        return this.walk(depth >= SOFT_DEPTH ? options[0] : r.pick(options), depth + 1);
      }
      case 'intersection': {
        const left = this.walk(def.left, depth + 1);
        const right = this.walk(def.right, depth + 1);
        return typeof left === 'object' &&
          left !== null &&
          typeof right === 'object' &&
          right !== null
          ? { ...left, ...right }
          : left;
      }
      case 'tuple': {
        const items = (def.items as unknown[]).map((item) => this.walk(item, depth + 1));
        return items;
      }
      case 'record': {
        const out: Record<string, unknown> = {};
        const count = depth >= SOFT_DEPTH ? 0 : r.int(1, 2);
        for (let i = 0; i < count; i++) {
          out[String(this.walk(def.keyType, depth + 1))] = this.walk(def.valueType, depth + 1);
        }
        return out;
      }
      case 'set': {
        const out = new Set<unknown>();
        const count = depth >= SOFT_DEPTH ? 0 : r.int(1, 2);
        for (let i = 0; i < count; i++) out.add(this.walk(def.valueType, depth + 1));
        return out;
      }
      case 'map': {
        const out = new Map<unknown, unknown>();
        const count = depth >= SOFT_DEPTH ? 0 : r.int(1, 2);
        for (let i = 0; i < count; i++) {
          out.set(this.walk(def.keyType, depth + 1), this.walk(def.valueType, depth + 1));
        }
        return out;
      }
      case 'pipe':
        return this.walk(def.in, depth);
      case 'lazy':
        return this.walk((def.getter as () => unknown)(), depth + 1);
      default:
        throw new Error(`fake llm: cannot generate zod type "${def.type}"`);
    }
  }

  private word(): string {
    return this.rng.pick(WORDS);
  }

  private string(def: Def): string {
    const r = this.rng;
    let min = 0;
    let max = Number.POSITIVE_INFINITY;
    let prefix = '';
    let suffix = '';
    let includes = '';
    for (const c of checksOf(def)) {
      if (c.check === 'min_length') min = Math.max(min, num(c.minimum) ?? 0);
      else if (c.check === 'max_length') max = Math.min(max, num(c.maximum) ?? max);
      else if (c.check === 'length_equals') {
        min = num(c.length) ?? min;
        max = min;
      } else if (c.check === 'string_format') {
        if (c.format === 'starts_with') prefix = String(c.prefix);
        if (c.format === 'ends_with') suffix = String(c.suffix);
        if (c.format === 'includes') includes = String(c.includes);
      }
    }
    const n = r.int(10, 9999);
    switch (def.format) {
      case 'email':
        return `${this.word()}${n}@example.com`;
      case 'uuid':
      case 'guid':
        return this.uuid();
      case 'url':
      case 'httpUrl':
        return `https://example.com/${this.word()}/${n}`;
      case 'datetime':
        return new Date(Date.UTC(2024, 0, 1) + r.int(0, 800) * 86_400_000).toISOString();
      case 'date':
        return new Date(Date.UTC(2024, 0, 1) + r.int(0, 800) * 86_400_000)
          .toISOString()
          .slice(0, 10);
      case 'time':
        return `${String(r.int(0, 23)).padStart(2, '0')}:${String(r.int(0, 59)).padStart(2, '0')}:00`;
      case 'ipv4':
        return `10.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(1, 254)}`;
      default:
        break;
    }
    let s = `${prefix}${includes}${this.word()} ${this.word()}`;
    const fixed = prefix.length + suffix.length;
    s = s.slice(0, Math.max(max - suffix.length, fixed > max ? 0 : prefix.length));
    while (s.length + suffix.length < min) s += 'x';
    return `${s}${suffix}`;
  }

  private uuid(): string {
    const hex = (len: number): string =>
      Array.from({ length: len }, () => this.rng.int(0, 15).toString(16)).join('');
    return `${hex(8)}-${hex(4)}-4${hex(3)}-${this.rng.pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;
  }

  private number(def: Def): number {
    const r = this.rng;
    let isInt = typeof def.format === 'string' && def.format.includes('int');
    let lo: number | undefined;
    let hi: number | undefined;
    let loExclusive = false;
    let hiExclusive = false;
    let multipleOf: number | undefined;
    for (const c of checksOf(def)) {
      if (c.check === 'greater_than') {
        lo = num(c.value);
        loExclusive = c.inclusive === false;
      } else if (c.check === 'less_than') {
        hi = num(c.value);
        hiExclusive = c.inclusive === false;
      } else if (c.check === 'multiple_of') {
        multipleOf = num(c.value);
      } else if (c.check === 'number_format' && typeof c.format === 'string') {
        if (c.format.includes('int')) isInt = true;
      }
    }
    const eps = isInt ? 1 : 0.001;
    if (lo !== undefined && loExclusive) lo += eps;
    if (hi !== undefined && hiExclusive) hi -= eps;
    const low = lo ?? (hi !== undefined ? Math.min(0, hi - 100) : 0);
    const high = hi ?? low + 100;
    if (multipleOf !== undefined && multipleOf > 0) {
      const first = Math.ceil(low / multipleOf);
      const last = Math.floor(high / multipleOf);
      return r.int(first, Math.max(first, last)) * multipleOf;
    }
    if (isInt) {
      const a = Math.ceil(low);
      return r.int(a, Math.max(a, Math.floor(high)));
    }
    return Math.round((low + r.next() * (high - low)) * 1000) / 1000;
  }

  private array(def: Def, depth: number): unknown[] {
    let min = 0;
    let max = Number.POSITIVE_INFINITY;
    for (const c of checksOf(def)) {
      if (c.check === 'min_length') min = Math.max(min, num(c.minimum) ?? 0);
      else if (c.check === 'max_length') max = Math.min(max, num(c.maximum) ?? max);
      else if (c.check === 'length_equals') {
        min = num(c.length) ?? min;
        max = min;
      }
    }
    const wanted = depth >= SOFT_DEPTH ? min : this.rng.int(Math.max(min, 1), Math.max(min, 3));
    const length = Math.min(wanted, max);
    return Array.from({ length }, () => this.walk(def.element, depth + 1));
  }

  private object(def: Def, depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
      const value = this.walk(child, depth + 1);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
}

/**
 * Offline stand-in for an LLM. It builds a value by walking the zod schema,
 * seeded from `(purpose, prompt)`, so the same call always gives the same
 * answer, and the result is always checked against the schema.
 */
export class FakeLlm implements LlmPort {
  constructor(private readonly env: Pick<Env, 'NODE_ENV'>) {
    assertFakeAllowed(env);
  }

  generateObject<T>(a: {
    purpose: string;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    documents?: { mediaType: string; data: Uint8Array }[];
  }): Promise<T> {
    assertFakeAllowed(this.env);
    try {
      const generator = new Generator(SeededRng.fromText(a.purpose, a.prompt));
      const candidate = generator.walk(a.schema, 0);
      const parsed = a.schema.safeParse(candidate);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        throw new Error(`fake llm: generated value failed the schema (${issues})`);
      }
      return Promise.resolve(parsed.data);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
