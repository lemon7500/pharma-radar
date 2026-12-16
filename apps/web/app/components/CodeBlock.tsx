import { useEffect, useRef, useState } from "react";
import { copyForButton } from "../lib/copy-for-button";
import { IconCheck, IconCopy } from "./icons";

type CopyProps = { text: string; label?: string; className?: string };

export function CopyButton(props: CopyProps) {
  return <CopyAction key={props.text} {...props} />;
}

function CopyAction({ text, label = "复制", className = "" }: CopyProps) {
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const pending = useRef(false);
  const copied = status === "copied";
  const caption = copied ? "已复制" : status === "failed" ? "请手动复制" : label;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setStatus("idle"), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-disabled={status === "copying" || undefined}
      onClick={async (event) => {
        // Native disabled blurs the button before the clipboard promise settles.
        if (pending.current) return;
        pending.current = true;
        const button = event.currentTarget;
        setStatus("copying");
        try {
          const ok = await copyForButton(button, text);
          if (button.isConnected) setStatus(ok ? "copied" : "failed");
        } finally {
          pending.current = false;
        }
      }}
      className={`inline-flex h-7 shrink-0 items-center whitespace-nowrap gap-1 rounded-mark border border-line bg-surface px-2 text-[12px] transition-colors ${copied ? "text-ok" : "text-ink-3 hover:border-line-strong hover:text-ink"} ${className}`}
      aria-label={caption}
      aria-live="polite"
    >
      <span key={copied ? "ok" : "copy"} className={copied ? "anim-swap-in" : ""}>
        {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
      </span>
      {caption}
    </button>
  );
}

/** Code panel on the page's quiet grey, with a copy button; `lang` is only a label. */
export function CodeBlock({ code, lang, title }: { code: string; lang?: string; title?: string }) {
  return (
    <div className="my-4 overflow-hidden rounded-card border border-line bg-surface">
      <div className="flex items-center justify-between border-b border-line-soft px-4 py-2">
        <span className="text-[12px] text-ink-4">{title ?? lang ?? ""}</span>
        <CopyButton text={code} />
      </div>
      <pre className="mono overflow-x-auto bg-bg-sunk/60 px-4 py-4 text-[12.5px] leading-[1.75] text-ink-2 dark:bg-bg-muted/40">
        <code>{code}</code>
      </pre>
    </div>
  );
}
