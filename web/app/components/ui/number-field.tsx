"use client";

import { useEffect, useState } from "react";

interface NumberFieldProps {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
  className?: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Value used when the field is left empty on blur (defaults to `min` ?? 0). */
  fallback?: number;
}

/**
 * Controlled numeric input that behaves like a normal text box while editing:
 *  - the field can be emptied (never snaps back to a stuck "0")
 *  - leading zeros are stripped as you type ("080" -> "80")
 *  - on blur an empty/invalid value falls back to `min` (or `fallback`)
 *
 * Keeps its own text state so mid-edit strings don't force the numeric parent
 * value on every keystroke. Reusable across all our forms.
 */
export function NumberField({
  value,
  onChange,
  min,
  max,
  step,
  className,
  placeholder,
  autoFocus,
  fallback,
}: NumberFieldProps) {
  const [text, setText] = useState<string>(String(value));

  // Sync when the external value changes (e.g. a form reseed) — but only when it
  // actually diverges, so we never clobber an equivalent in-progress edit.
  useEffect(() => {
    setText((t) => (Number(t) === value ? t : String(value)));
  }, [value]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    let raw = e.target.value;
    // Strip a leading zero that's followed by another digit ("080" -> "80"),
    // but keep a lone "0" and an empty string intact.
    if (/^-?0\d/.test(raw)) raw = String(Number(raw));
    setText(raw);
    if (raw === "" || raw === "-") return; // allow empty while typing; don't push
    const n = Number(raw);
    if (!Number.isNaN(n)) onChange(n);
  };

  const handleBlur = () => {
    if (text === "" || text === "-" || Number.isNaN(Number(text))) {
      const fb = fallback ?? min ?? 0;
      setText(String(fb));
      onChange(fb);
    }
  };

  return (
    <input
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      autoFocus={autoFocus}
      className={className}
      value={text}
      onChange={handleChange}
      onBlur={handleBlur}
    />
  );
}
