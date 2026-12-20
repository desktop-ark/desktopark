"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

// One-line text that clips with an ellipsis, plus a copy button that only shows
// up when the text is ACTUALLY clipped (measured, not guessed) — so short rows
// stay clean and long ones stay troubleshootable.

const COPIED_RESET_MS = 1500;

interface TruncatedTextProps {
  text: string;
  /** Classes for the text itself (colour, font, …). */
  className?: string;
  /** Accessible label for the copy button. */
  copyLabel?: string;
}

export function TruncatedText({ text, className, copyLabel = "Copy full text" }: TruncatedTextProps) {
  const textRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isClipped, setIsClipped] = useState(false);
  const [copied, setCopied] = useState(false);

  // Re-measure on mount, on text change, and whenever the column resizes.
  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => setIsClipped(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    } catch (err) {
      // Clipboard API needs a secure context; surface the reason in the console
      // rather than pretending the copy worked.
      console.error("[COPY] clipboard write failed:", String(err));
    }
  }, [text]);

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span ref={textRef} className={cn("block min-w-0 flex-1 truncate", className)} title={text}>
        {text}
      </span>
      {isClipped && (
        <button
          type="button"
          onClick={copy}
          aria-label={copyLabel}
          title={copied ? "Copied" : copyLabel}
          className="shrink-0 rounded p-1 text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      )}
    </span>
  );
}
