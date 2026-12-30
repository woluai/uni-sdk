// The part of JSON Schema an action's `params` may use: the same part Wolu takes
// when an action is registered, so what passes here registers. No `pattern` or
// `$ref`, and a small, shallow schema.

type Schema = Record<string, unknown>;

const MAX_CHARS = 16_000;
const MAX_NODES = 200;
const MAX_DEPTH = 6;
const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const NUMBERS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
];
const KEYS = [
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "uniqueItems",
  "description",
  "title",
  "default",
  ...NUMBERS,
];

const isObject = (v: unknown): v is Schema =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** Why `schema` can't be an action's `params`, or null. */
export function schemaError(schema: unknown): string | null {
  if (!isObject(schema) || schema.type !== "object") {
    return 'params must be a schema of type "object"';
  }
  if (JSON.stringify(schema).length > MAX_CHARS) return "params is too large";
  let nodes = 0;
  const walk = (s: unknown, depth: number): string | null => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return "params is too large or too deep";
    if (!isObject(s)) return "every schema must be an object";
    const unknown = Object.keys(s).find((k) => !KEYS.includes(k));
    if (unknown) return `"${unknown}" isn't supported`;
    if (s.type !== undefined && !TYPES.includes(s.type as string)) {
      return `unknown type ${JSON.stringify(s.type)}`;
    }
    if (NUMBERS.some((k) => s[k] !== undefined && !Number.isFinite(s[k]))) {
      return "limits must be numbers";
    }
    if (s.multipleOf !== undefined && !((s.multipleOf as number) > 0)) {
      return "multipleOf must be above 0";
    }
    const list = s.enum;
    if (
      list !== undefined &&
      !(Array.isArray(list) && list.length > 0 && list.length <= 100 && list.every(isScalar))
    ) {
      return "enum must list 1 to 100 plain values";
    }
    if (s.const !== undefined && !isScalar(s.const)) return "const must be a plain value";
    const required = s.required;
    if (
      required !== undefined &&
      !(Array.isArray(required) && required.every((r) => typeof r === "string"))
    ) {
      return "required must list names";
    }
    const inner: unknown[] = [];
    if (s.properties !== undefined) {
      if (!isObject(s.properties)) return "properties must be an object";
      inner.push(...Object.values(s.properties));
    }
    if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") {
      inner.push(s.additionalProperties);
    }
    if (s.items !== undefined) inner.push(s.items);
    if (s.anyOf !== undefined) {
      if (!Array.isArray(s.anyOf) || !s.anyOf.length || s.anyOf.length > 8) {
        return "anyOf takes 1 to 8 schemas";
      }
      inner.push(...s.anyOf);
    }
    for (const next of inner) {
      const why = walk(next, depth + 1);
      if (why) return why;
    }
    return null;
  };
  return walk(schema, 1);
}

const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function numberError(s: Schema, n: number, path: string): string | null {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = s as Record<
    string,
    number | undefined
  >;
  if (minimum !== undefined && n < minimum) return `${path} is below ${minimum}`;
  if (maximum !== undefined && n > maximum) return `${path} is above ${maximum}`;
  if (exclusiveMinimum !== undefined && n <= exclusiveMinimum) {
    return `${path} must be above ${exclusiveMinimum}`;
  }
  if (exclusiveMaximum !== undefined && n >= exclusiveMaximum) {
    return `${path} must be below ${exclusiveMaximum}`;
  }
  if (multipleOf !== undefined && !Number.isInteger(n / multipleOf)) {
    return `${path} must be a multiple of ${multipleOf}`;
  }
  return null;
}

function sizeError(n: number, min: unknown, max: unknown, what: string, path: string) {
  if (typeof min === "number" && n < min) return `${path} needs at least ${min} ${what}`;
  if (typeof max === "number" && n > max) return `${path} takes at most ${max} ${what}`;
  return null;
}

function arrayError(s: Schema, list: unknown[], path: string): string | null {
  const size = sizeError(list.length, s.minItems, s.maxItems, "items", path);
  if (size) return size;
  if (s.uniqueItems && new Set(list.map((v) => JSON.stringify(v))).size !== list.length) {
    return `${path} repeats an item`;
  }
  for (let i = 0; s.items && i < list.length; i++) {
    const why = valueError(s.items as Schema, list[i], `${path}/${i}`);
    if (why) return why;
  }
  return null;
}

function objectError(s: Schema, object: Schema, path: string): string | null {
  const keys = Object.keys(object);
  const size = sizeError(keys.length, s.minProperties, s.maxProperties, "properties", path);
  if (size) return size;
  const required = s.required as string[] | undefined;
  const missing = required?.find((k) => !Object.hasOwn(object, k));
  if (missing) return `${path}/${missing} is required`;
  const properties = s.properties as Schema | undefined;
  for (const key of keys) {
    const own =
      properties && Object.hasOwn(properties, key) ? properties[key] : s.additionalProperties;
    if (own === false) return `${path}/${key} isn't a known argument`;
    if (own && own !== true) {
      const why = valueError(own as Schema, object[key], `${path}/${key}`);
      if (why) return why;
    }
  }
  return null;
}

/** Why `value` doesn't fit a schema that passed `schemaError`, or null. */
export function valueError(s: Schema, value: unknown, path = "args"): string | null {
  const type = typeOf(value);
  if (s.type && !(s.type === type || (s.type === "integer" && Number.isInteger(value)))) {
    return `${path} must be ${s.type}`;
  }
  const list = s.enum as unknown[] | undefined;
  if (list && !list.includes(value)) return `${path} must be one of: ${list.join(", ")}`;
  if (s.const !== undefined && value !== s.const) {
    return `${path} must be ${JSON.stringify(s.const)}`;
  }
  const choices = s.anyOf as Schema[] | undefined;
  if (choices?.every((o) => valueError(o, value, path))) return `${path} fits none of the choices`;
  if (type === "number") return numberError(s, value as number, path);
  if (type === "string") {
    const length = [...(value as string)].length;
    return sizeError(length, s.minLength, s.maxLength, "characters", path);
  }
  if (type === "array") return arrayError(s, value as unknown[], path);
  if (type === "object") return objectError(s, value as Schema, path);
  return null;
}
