/**
 * Non-coercing validation follows MagPie lib/prefix.mjs validateCalls,
 * f23606053e5ff57348e4f6556e9aadd5757f039f (MIT), copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 */
import { Check } from "typebox/value";
import { object, type JsonObject } from "./hajimi-gemini-json.js";

const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValues = new Set(["items", "additionalItems", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "propertyNames", "not", "if", "then", "else", "contentSchema"]);

/** Match reference validateFormats:false locally, never change global registries. */
function structuralSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(structuralSchema);
  const schema = object(value);
  if (!schema) return value;
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "format").map(([key, child]) => {
    const children = object(child);
    if (schemaMaps.has(key) && children) {
      return [key, Object.fromEntries(Object.entries(children).map(([name, schema]) => [name, structuralSchema(schema)]))];
    }
    return [key, schemaLists.has(key) || schemaValues.has(key) ? structuralSchema(child) : child];
  }));
}

/** Validate actual wire declarations, with no coercion, defaults, or mutation. */
export function hajimiSchemaMatches(schema: JsonObject | boolean, args: unknown): boolean {
  return Check(object(structuralSchema(schema)) ?? schema, args);
}
