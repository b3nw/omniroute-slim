/** One providerSpecificData input an extension adds to EditConnectionModal. */
export type EditConnectionField = {
  /** providerSpecificData key the value is loaded from and saved to (e.g. "clientId"). */
  key: string;
  /** Older providerSpecificData keys consulted, in order, when loading a non-secret value. */
  fallbackKeys?: string[];
  /** "providers" namespace message key, with the English text used when it is missing. */
  labelKey: string;
  labelFallback: string;
  placeholderKey?: string;
  placeholderFallback?: string;
  /**
   * Secret values render as password inputs and are never pre-filled (provider API responses
   * strip them). Leaving one blank omits it from the update, so the stored secret is kept.
   */
  secret?: boolean;
  /**
   * Connection auth types the field applies to; omitted means all. A connection of any other
   * auth type neither renders the field nor has its value written to providerSpecificData.
   */
  authTypes?: ("oauth" | "apikey")[];
};

/** Extra credential/metadata inputs shown when editing a connection of one provider. */
export type EditConnectionFieldsExtension = {
  fields: EditConnectionField[];
};

/**
 * Extension point: EditConnectionModal providerSpecificData fields, keyed by
 * provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; a
 * provider listed here gets its fields rendered in the edit-connection modal,
 * and non-blank values are saved into providerSpecificData.
 */
export const privateEditConnectionFields: Record<string, EditConnectionFieldsExtension> = {};
