"use client";
/**
 * Shared inline context-window override editor for model rows (#14337).
 *
 * Used by ModelRow (catalog models of native providers). The row lays the
 * controls out in two places — badge/input next to the model id, pencil among
 * the action buttons — so the behavior lives in one hook and the markup in two
 * small components.
 *
 * Opt-in: a row without an `onSave` callback renders nothing from this module.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { providerText } from "../providerPageHelpers";

type Translator = (key: string, values?: Record<string, unknown>) => string;

/**
 * #4125: parse the free-text "Context Window Override" field. Blank → no override
 * (`value: null`, not an error). A non-empty value must be a positive whole number of
 * tokens; anything else is rejected. Shared by the custom-model add/edit forms and
 * the inline row editor.
 */
export function parseContextWindowOverrideInput(raw: string): {
  value: number | null;
  invalid: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d+$/.test(trimmed)) return { value: null, invalid: true };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { value: null, invalid: true };
  return { value: parsed, invalid: false };
}

export interface UseContextWindowOverrideEditorArgs {
  modelId: string;
  override?: number | null;
  onSave?: (modelId: string, value: number | null) => Promise<boolean | void>;
  disabled?: boolean;
  saving?: boolean;
}

export function useContextWindowOverrideEditor({
  modelId,
  override,
  onSave,
  disabled = false,
  saving = false,
}: UseContextWindowOverrideEditorArgs) {
  const [editing, setEditing] = useState(false);
  const [value, setValueState] = useState("");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const baselineOverrideRef = useRef<number | null>(null);

  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled && editing && !dirtyRef.current) {
        setValueState(typeof override === "number" ? String(override) : "");
        baselineOverrideRef.current = typeof override === "number" ? override : null;
      }
    });
    return () => {
      cancelled = true;
    };
  }, [editing, override]);

  const setValue = useCallback((next: string | ((prev: string) => string)) => {
    dirtyRef.current = true;
    setDirty(true);
    setValueState(next);
  }, []);

  const start = () => {
    if (disabled) return;
    const initialOverride = typeof override === "number" ? override : null;
    baselineOverrideRef.current = initialOverride;
    dirtyRef.current = false;
    setDirty(false);
    setValueState(typeof override === "number" ? String(override) : "");
    setEditing(true);
  };

  const cancel = () => {
    dirtyRef.current = false;
    setDirty(false);
    setEditing(false);
  };

  const submit = async () => {
    if (!onSave || disabled || saving) return;
    // On save/Enter from an UNTOUCHED draft: resync value from the live override
    // and skip the PUT entirely so an untouched inline draft never deletes or
    // overwrites a concurrently-changed override (#16178).
    if (!dirtyRef.current) {
      setValueState(typeof override === "number" ? String(override) : "");
      baselineOverrideRef.current = typeof override === "number" ? override : null;
      setEditing(false);
      return;
    }

    const parsed = parseContextWindowOverrideInput(value);
    // Invalid input keeps the editor open rather than silently discarding the
    // value or writing a wrong one; the section surfaces the message.
    if (parsed.invalid) {
      try {
        await onSave(modelId, Number.NaN);
      } catch {
        // Keep the editor open with the user's draft intact on rejection.
      }
      return;
    }
    // Only send a destructive clear (null) when a confirmed numeric override exists.
    // Submitting a blank input when no override exists closes cleanly without a PUT.
    if (
      parsed.value === null &&
      (typeof baselineOverrideRef.current !== "number" || typeof override !== "number")
    ) {
      dirtyRef.current = false;
      setDirty(false);
      setEditing(false);
      return;
    }
    try {
      const saved = await onSave(modelId, parsed.value);
      if (saved !== false) {
        baselineOverrideRef.current = parsed.value;
        dirtyRef.current = false;
        setDirty(false);
        setEditing(false);
      }
    } catch {
      // Keep the editor open with the user's draft intact when save throws.
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (disabled || saving) return;
      void submit();
    }
    if (e.key === "Escape") cancel();
  };

  return { editing, value, setValue, dirty, start, cancel, submit, onKeyDown };
}

export type ContextWindowOverrideEditorState = ReturnType<typeof useContextWindowOverrideEditor>;

/** Text input that grabs focus (and selects its seed value) when it mounts. */
function FocusedInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return <input ref={ref} {...props} />;
}

/** The context-window badge (when an override exists) or the inline input + save/cancel. */
export function ContextWindowOverrideField({
  editor,
  override,
  disabled = false,
  saving,
  t,
}: {
  editor: ContextWindowOverrideEditorState;
  override?: number | null;
  disabled?: boolean;
  saving?: boolean;
  t: Translator;
}) {
  if (editor.editing) {
    const isBlocked = Boolean(disabled || saving);
    return (
      <span className="flex items-center gap-1">
        <FocusedInput
          type="text"
          inputMode="numeric"
          value={editor.value}
          onChange={(e) => editor.setValue(e.target.value)}
          onKeyDown={editor.onKeyDown}
          disabled={isBlocked}
          placeholder={t("contextWindowOverridePlaceholder")}
          title={t("contextWindowOverrideHint")}
          aria-label={t("contextWindowOverrideLabel")}
          className="w-28 rounded border border-primary/50 bg-surface px-1 py-0.5 text-[10px] text-text-main outline-none"
        />
        <button
          onClick={() => void editor.submit()}
          disabled={isBlocked}
          className="rounded p-0.5 text-text-muted hover:bg-sidebar hover:text-primary disabled:opacity-40"
          title={providerText(t, "save", "Save")}
          aria-label={providerText(t, "save", "Save")}
        >
          <span className="material-symbols-outlined text-sm">check</span>
        </button>
        <button
          onClick={editor.cancel}
          disabled={saving}
          className="rounded p-0.5 text-text-muted hover:bg-sidebar hover:text-primary disabled:opacity-40"
          title={providerText(t, "cancel", "Cancel")}
          aria-label={providerText(t, "cancel", "Cancel")}
        >
          <span className="material-symbols-outlined text-sm">close</span>
        </button>
      </span>
    );
  }
  if (typeof override !== "number") return null;
  return (
    <span
      className="shrink-0 rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
      title={t("contextWindowOverrideHint")}
    >
      {override.toLocaleString()}
    </span>
  );
}

/** The pencil that opens the editor. Hidden while editing. */
export function ContextWindowOverrideEditButton({
  editor,
  disabled = false,
  t,
}: {
  editor: ContextWindowOverrideEditorState;
  disabled?: boolean;
  t: Translator;
}) {
  if (editor.editing) return null;
  return (
    <button
      onClick={editor.start}
      disabled={disabled}
      className="rounded p-0.5 text-text-muted hover:bg-sidebar hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
      title={t("contextWindowOverrideLabel")}
      aria-label={t("contextWindowOverrideLabel")}
    >
      <span className="material-symbols-outlined text-sm">edit</span>
    </button>
  );
}
