import {
  privateEditConnectionFields,
  type EditConnectionField,
} from "@/extensions/editConnectionFields";

/**
 * Edit-connection fields registered through src/extensions/editConnectionFields.tsx. Fields
 * scoped with `authTypes` apply only to connections of a listed auth type.
 */
export function getEditConnectionFields(
  provider: string | undefined,
  authType: string | undefined
): EditConnectionField[] {
  if (!provider || !Object.hasOwn(privateEditConnectionFields, provider)) return [];
  const fields = privateEditConnectionFields[provider]?.fields;
  if (!Array.isArray(fields)) return [];
  return fields.filter(
    (field) =>
      !Array.isArray(field.authTypes) || field.authTypes.some((allowed) => allowed === authType)
  );
}

/** Initial input values: stored non-secret values, always blank for secrets. */
export function getInitialEditConnectionFieldValues(
  provider: string | undefined,
  authType: string | undefined,
  providerSpecificData: Record<string, unknown> | null | undefined
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of getEditConnectionFields(provider, authType)) {
    let value = "";
    if (!field.secret) {
      for (const key of [field.key, ...(field.fallbackKeys ?? [])]) {
        const stored = providerSpecificData?.[key];
        if (typeof stored === "string" && stored) {
          value = stored;
          break;
        }
      }
    }
    values[field.key] = value;
  }
  return values;
}

/**
 * Copy non-blank (trimmed) values into the outgoing providerSpecificData. Blank values are
 * left out so the PUT route's { ...existing, ...incoming } merge keeps what is stored —
 * notably secrets, which the client never receives. Fields outside the connection's auth
 * type are never written.
 */
export function applyEditConnectionFieldValues(
  provider: string | undefined,
  authType: string | undefined,
  values: Record<string, string>,
  target: Record<string, unknown>
): void {
  for (const field of getEditConnectionFields(provider, authType)) {
    const value = values[field.key]?.trim();
    if (value) target[field.key] = value;
    else if (field.secret) delete target[field.key];
  }
}
