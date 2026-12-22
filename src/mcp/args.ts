/**
 * Tool arguments as models really send them.
 *
 * Models differ in how they fill a JSON Schema: some send `null` (or "") for every optional field they don't use,
 * numbers and booleans as strings ("0", "true"), arrays and objects as JSON text ("[]"), or an enum in another case.
 * A strict validator turns each of those into a failed call that the model has to notice and repair, and weaker
 * models often repeat it. Every tool's input therefore goes through `lenient()`: the value is first brought to the
 * shape the schema describes, where that is unambiguous, and only then validated. The schema the client sees is
 * unchanged.
 */
import { z } from 'zod';

type Json = Record<string, unknown>;
type Std = z.ZodType['~standard'];

/** `shape` as a z.object whose validation first normalizes the arguments (see the file comment). */
export function lenient<S extends z.ZodRawShape>(shape: S): z.ZodObject<S> {
  const inner = z.object(shape);
  const std = inner['~standard'] as Std;
  let schema: Json | undefined;
  const jsonSchema = (): Json => schema ??= z.toJSONSchema(inner, { io: 'input', unrepresentable: 'any' }) as Json;
  // A Standard Schema of its own: same JSON Schema and output type, normalized input.
  const wrapped: Std = { ...std, validate: (value: unknown) => std.validate(normalizeArgs(jsonSchema(), value)) };
  return new Proxy(inner, { get: (target, key, receiver) => key === '~standard' ? wrapped : Reflect.get(target, key, receiver) });
}

/** Bring `value` to the shape `schema` (JSON Schema) describes, where the intent is unambiguous; otherwise leave it. */
export function normalizeArgs(schema: Json, value: unknown): unknown {
  // Some clients send the whole arguments object as JSON text.
  if (typeof value === 'string' && /^\s*\{/.test(value)) value = parseJson(value) ?? value;
  if (value === null || value === undefined) return {};
  return normalize(schema, value);
}

function normalize(schema: Json, value: unknown): unknown {
  const types = typesOf(schema);
  if (schema.anyOf || schema.oneOf) {
    for (const option of (schema.anyOf ?? schema.oneOf) as Json[]) {
      const v = normalize(option, value);
      if (matches(option, v)) return v;
    }
    return value;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      const hit = (schema.enum as unknown[]).find(e => typeof e === 'string' && e.toLowerCase() === s.toLowerCase());
      if (hit !== undefined) return hit;
    }
    if (types.includes('string')) return value;
    if ((types.includes('number') || types.includes('integer')) && /^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (types.includes('boolean') && /^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
    if ((types.includes('array') && s.startsWith('[')) || (types.includes('object') && s.startsWith('{'))) {
      const parsed = parseJson(s);
      if (parsed !== undefined) return normalize(schema, parsed);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (types.includes('array') && schema.items && typeof schema.items === 'object') return value.map(v => normalize(schema.items as Json, v));
    // One item where a list is expected.
    return value;
  }
  if (value && typeof value === 'object') {
    if (types.includes('array') && !types.includes('object') && schema.items && matches(schema.items as Json, normalize(schema.items as Json, value))) return [normalize(schema.items as Json, value)];
    const props = schema.properties as Record<string, Json> | undefined;
    if (!props) return value;
    const required = new Set((schema.required as string[] | undefined) ?? []);
    const out: Json = {};
    for (const [key, v] of Object.entries(value as Json)) {
      const prop = props[key];
      // An optional field sent as null, or as "" where "" isn't a meaningful value, means "not given".
      if (prop && !required.has(key) && (v === null || (v === '' && !typesOf(prop).includes('string')))) continue;
      out[key] = prop ? normalize(prop, v) : v;
    }
    return out;
  }
  return value;
}

function typesOf(schema: Json): string[] {
  const t = schema.type;
  if (Array.isArray(t)) return t as string[];
  if (typeof t === 'string') return [t];
  if (Array.isArray(schema.enum)) return [...new Set((schema.enum as unknown[]).map(e => typeof e))].map(t => t === 'number' ? 'number' : t);
  return [];
}

function matches(schema: Json, value: unknown): boolean {
  const types = typesOf(schema);
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  if (!types.length) return true;
  return types.some(t => t === 'null' ? value === null : t === 'array' ? Array.isArray(value) : t === 'integer' ? Number.isInteger(value) : t === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value) : typeof value === t);
}

function parseJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return undefined; }
}
