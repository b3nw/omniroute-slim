/**
 * Gemini `Schema` (an OpenAPI 3.0 subset) → portable JSON Schema.
 *
 * Gemini spells types as enum names (`OBJECT`, `["STRING", "NULL"]`), marks a nullable
 * field with a sibling `nullable: true`, orders properties with `propertyOrdering`, and
 * serializes protobuf int64 bounds (`minItems`, `maxLength`, ...) as JSON strings.
 * OpenAI-compatible targets (and the system guidance non-Gemini targets receive) need
 * plain JSON Schema instead: lowercase types, a real `null` union, numeric bounds and
 * no Gemini-only keywords.
 *
 * Recursion is schema-position aware: map containers (`properties`, `$defs`, ...)
 * keep every user key verbatim (`__proto__` included, as an own data property) and
 * only convert the subschema values, and literal data (`enum`, `const`, `default`,
 * `examples`, `required`) is never rewritten, so a property literally named `type` or
 * `nullable` survives untouched.
 *
 * Pure leaf (zero imports): never mutates its input.
 */

type JsonRecord = Record<string, unknown>;

const MAX_DEPTH = 32;

/** Keywords whose value maps user-chosen names to subschemas. */
const MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** Keywords whose value is a list of subschemas. */
const SCHEMA_LIST_KEYWORDS = new Set(["prefixItems", "anyOf", "oneOf", "allOf"]);

/** Keywords whose value is one subschema (booleans pass through verbatim). */
const SCHEMA_KEYWORDS = new Set([
  "items",
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
]);

/** OpenAPI / Gemini-only keywords JSON Schema validators do not understand. */
const DROPPED_KEYWORDS = new Set(["nullable", "propertyOrdering", "example", "enumDescriptions"]);

/** Bounds Gemini serializes as protobuf int64 (JSON strings). */
const NUMERIC_KEYWORDS = new Set([
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);

/** Keywords that never restrict which instances validate (annotations / definitions). */
const ANNOTATION_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$anchor",
  "$comment",
  "$defs",
  "definitions",
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

/**
 * Keywords lifted from a nullable node onto its `anyOf` wrapper: annotations stay where
 * readers look for them, and `$defs` stays at the root so local `$ref`s still resolve.
 */
const HOISTED_KEYWORDS = [
  "$schema",
  "$id",
  "$defs",
  "definitions",
  "title",
  "description",
  "default",
];

const NULL_SCHEMA: JsonRecord = { type: "null" };

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/** Own data property even for `__proto__` (plain assignment would hit the setter). */
function setOwnProp(target: JsonRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Lowercase a Gemini type (string or list); `TYPE_UNSPECIFIED` means "no type". */
function normalizeType(value: unknown): unknown {
  if (typeof value === "string") {
    const type = value.toLowerCase();
    return type === "type_unspecified" ? undefined : type;
  }
  if (!Array.isArray(value)) return value;
  const types: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const type = entry.toLowerCase();
    if (type !== "type_unspecified" && !types.includes(type)) types.push(type);
  }
  return types.length > 0 ? types : undefined;
}

/** A finite number for a numeric string bound; anything else stays as it was. */
function coerceNumeric(value: unknown): unknown {
  if (typeof value !== "string" || value.trim() === "") return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : value;
}

function widenType(type: unknown): unknown {
  if (type === "null") return type;
  if (typeof type === "string") return [type, "null"];
  if (Array.isArray(type)) return type.includes("null") ? type : [...type, "null"];
  return type;
}

function withNullValue(values: unknown[]): unknown[] {
  return values.includes(null) ? values : [...values, null];
}

/** An `anyOf` branch that already admits `null` (no extra null branch needed). */
function branchAllowsNull(branch: unknown): boolean {
  const b = asRecord(branch);
  if (!b) return false;
  return (
    b.type === "null" ||
    (Array.isArray(b.type) && b.type.includes("null")) ||
    b.const === null ||
    (Array.isArray(b.enum) && b.enum.includes(null))
  );
}

/** `{ anyOf: [node, { type: "null" }] }`, with annotations / `$defs` on the wrapper. */
function wrapNullable(node: JsonRecord): JsonRecord {
  const inner: JsonRecord = { ...node };
  const outer: JsonRecord = { anyOf: [inner, { ...NULL_SCHEMA }] };
  for (const key of HOISTED_KEYWORDS) {
    if (Object.prototype.hasOwnProperty.call(inner, key)) {
      setOwnProp(outer, key, inner[key]);
      delete inner[key];
    }
  }
  return outer;
}

/**
 * OpenAPI `nullable: true` → a JSON Schema that also accepts `null`, choosing the
 * least invasive form that actually validates `null` for this node.
 */
function applyNullable(node: JsonRecord): JsonRecord {
  if ("const" in node) return node.const === null ? node : wrapNullable(node);
  // oneOf is exclusive (a branch admitting null indirectly — nested combinator, `$ref`,
  // `{}`, `true` — would make null match twice), and allOf / $ref / not / if constrain
  // every instance, so null needs an outer alternative rather than a combinator edit.
  if (
    Array.isArray(node.oneOf) ||
    node.allOf !== undefined ||
    node.$ref !== undefined ||
    node.not !== undefined ||
    node.if !== undefined
  ) {
    return wrapNullable(node);
  }
  if (Array.isArray(node.anyOf)) {
    const out: JsonRecord = { ...node };
    if (!node.anyOf.some(branchAllowsNull)) out.anyOf = [...node.anyOf, { ...NULL_SCHEMA }];
    if (out.type !== undefined) out.type = widenType(out.type);
    if (Array.isArray(out.enum)) out.enum = withNullValue(out.enum);
    return out;
  }
  if (Array.isArray(node.enum)) {
    const out: JsonRecord = { ...node, enum: withNullValue(node.enum) };
    if (out.type !== undefined) out.type = widenType(out.type);
    return out;
  }
  if (node.type !== undefined) return { ...node, type: widenType(node.type) };
  // Untyped: `{}` (annotations only) already accepts null; anything else needs a wrapper.
  const restricts = Object.keys(node).some((key) => !ANNOTATION_KEYWORDS.has(key));
  return restricts ? wrapNullable(node) : node;
}

function convertMap(value: JsonRecord, depth: number): JsonRecord {
  const out: JsonRecord = {};
  for (const [name, subschema] of Object.entries(value)) {
    setOwnProp(out, name, convertGeminiSchemaToJsonSchema(subschema, depth + 1));
  }
  return out;
}

function convertList(value: unknown[], depth: number): unknown[] {
  return value.map((subschema) => convertGeminiSchemaToJsonSchema(subschema, depth + 1));
}

/** Shallow fallback past the depth guard: drop Gemini-only keywords, no recursion. */
function shallowFallback(record: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (!DROPPED_KEYWORDS.has(key)) setOwnProp(out, key, value);
  }
  return out;
}

/**
 * Convert a Gemini / OpenAPI 3.0 schema into portable JSON Schema (see module doc).
 * Non-object values are returned as-is; arrays convert element-wise.
 */
export function convertGeminiSchemaToJsonSchema(schema: unknown, depth = 0): unknown {
  if (Array.isArray(schema)) {
    return depth > MAX_DEPTH ? [...schema] : convertList(schema, depth);
  }
  const record = asRecord(schema);
  if (!record) return schema;
  if (depth > MAX_DEPTH) return shallowFallback(record);

  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (DROPPED_KEYWORDS.has(key) || (key === "format" && value === "enum")) continue;
    if (key === "type") {
      const type = normalizeType(value);
      if (type !== undefined) setOwnProp(out, key, type);
    } else if (MAP_KEYWORDS.has(key) && asRecord(value)) {
      setOwnProp(out, key, convertMap(value as JsonRecord, depth));
    } else if ((SCHEMA_LIST_KEYWORDS.has(key) || key === "items") && Array.isArray(value)) {
      setOwnProp(out, key, convertList(value, depth));
    } else if (SCHEMA_KEYWORDS.has(key) && asRecord(value)) {
      setOwnProp(out, key, convertGeminiSchemaToJsonSchema(value, depth + 1));
    } else if (NUMERIC_KEYWORDS.has(key)) {
      setOwnProp(out, key, coerceNumeric(value));
    } else {
      // Literal data (enum, const, default, examples, required) and unknown keywords.
      setOwnProp(out, key, value);
    }
  }
  return record.nullable === true ? applyNullable(out) : out;
}
