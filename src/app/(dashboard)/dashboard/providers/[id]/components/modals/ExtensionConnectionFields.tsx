"use client";

import { Input } from "@/shared/components";
import { providerText, type ProviderMessageTranslator } from "../../providerPageHelpers";
import { getEditConnectionFields } from "./connectionExtensionFields";

type ExtensionConnectionFieldsProps = {
  provider?: string;
  authType?: string;
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
  t: ProviderMessageTranslator;
};

/** Inputs an extension registers for its provider through src/extensions/editConnectionFields. */
export default function ExtensionConnectionFields({
  provider,
  authType,
  values,
  onChange,
  t,
}: ExtensionConnectionFieldsProps) {
  const fields = getEditConnectionFields(provider, authType);
  if (fields.length === 0) return null;
  return (
    <>
      {fields.map((field) => (
        <Input
          key={field.key}
          label={providerText(t, field.labelKey, field.labelFallback)}
          type={field.secret ? "password" : "text"}
          value={values[field.key] ?? ""}
          onChange={(e) => onChange(field.key, e.target.value)}
          placeholder={
            field.placeholderKey
              ? providerText(t, field.placeholderKey, field.placeholderFallback ?? "")
              : field.secret
                ? providerText(
                    t,
                    "leaveBlankKeepCurrentSecret",
                    field.placeholderFallback ?? "Leave blank to keep current secret"
                  )
                : field.placeholderFallback
          }
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
        />
      ))}
    </>
  );
}
