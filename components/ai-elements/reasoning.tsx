"use client";
import { useI18n, useT, englishT, type T } from "@/lib/i18n";

import { useControllableState } from "@radix-ui/react-use-controllable-state";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { ChevronDownIcon } from "lucide-react";
import { BrailleSpinner } from "@/components/braille-spinner";
import type { ComponentProps, ReactNode } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Streamdown } from "streamdown";

import { translationChunks, transformMathDelimiters } from "@/src/core";
import { streamdownPlugins, streamdownRehypePlugins, streamdownRemend } from "./message";
import { mdComponents } from "@/components/md-blocks";
import { Shimmer } from "./shimmer";

interface ReasoningContextValue {
  isStreaming: boolean;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

export const useReasoning = () => {
  const context = useContext(ReasoningContext);
  if (!context) {
    throw new Error("Reasoning components must be used within Reasoning");
  }
  return context;
};

export type ReasoningProps = ComponentProps<typeof Collapsible> & {
  isStreaming?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

const AUTO_CLOSE_DELAY = 1000;

export const Reasoning = memo(
  ({
    className,
    isStreaming = false,
    open,
    defaultOpen,
    onOpenChange,
    children,
    ...props
  }: ReasoningProps) => {
    // COLLAPSED BY DEFAULT, ALWAYS (owner, streaming round 2026-10-01):
    // the old default opened on streaming and an auto-open effect
    // re-fought a manual collapse — the block "wasn't collapsible until
    // it finished". Collapsed is the default; opening is always the
    // learner's click; the auto-close after the stream still tidies a
    // row the learner had opened.
    const resolvedDefaultOpen = defaultOpen ?? false;

    const [isOpen, setIsOpen] = useControllableState<boolean>({
      defaultProp: resolvedDefaultOpen,
      onChange: onOpenChange,
      prop: open,
    });
    const hasEverStreamedRef = useRef(isStreaming);
    const [hasAutoClosed, setHasAutoClosed] = useState(false);

    // Auto-close when streaming ends (once only, and only if it ever streamed)
    useEffect(() => {
      if (
        hasEverStreamedRef.current &&
        !isStreaming &&
        isOpen &&
        !hasAutoClosed
      ) {
        const timer = setTimeout(() => {
          setIsOpen(false);
          setHasAutoClosed(true);
        }, AUTO_CLOSE_DELAY);

        return () => clearTimeout(timer);
      }
    }, [isStreaming, isOpen, setIsOpen, hasAutoClosed]);

    const handleOpenChange = useCallback(
      (newOpen: boolean) => {
        setIsOpen(newOpen);
      },
      [setIsOpen]
    );

    const contextValue = useMemo(
      () => ({ isOpen, isStreaming, setIsOpen }),
      [isOpen, isStreaming, setIsOpen]
    );

    return (
      <ReasoningContext.Provider value={contextValue}>
        <Collapsible
          className={cn("not-prose mb-4", className)}
          onOpenChange={handleOpenChange}
          open={isOpen}
          {...props}
        >
          {children}
        </Collapsible>
      </ReasoningContext.Provider>
    );
  }
);

export type ReasoningTriggerProps = ComponentProps<
  typeof CollapsibleTrigger
> & {
  getThinkingMessage?: (isStreaming: boolean) => ReactNode;
};

/* The settled label (owner round, 2026-10-05): static "Agent's thinking" —
   the duration was live-turn state that died on remount anyway ("thought
   for a few seconds"), bookkeeping for information we knowingly lose. The
   label pairs with the user's collapsed "Your thinking" rows — one
   language; motion (spinner + shimmer) stays the working signal. */
const defaultGetThinkingMessage = (isStreaming: boolean, t: T = englishT) => {
  if (isStreaming) {
    return <Shimmer duration={1}>{t("graph.thinking")}</Shimmer>;
  }
  return <p>{t("graph.agents.thinking")}</p>;
};

export const ReasoningTrigger = memo(
  ({
    className,
    children,
    getThinkingMessage,
    ...props
  }: ReasoningTriggerProps) => {
	const t = useT();
    const { isStreaming, isOpen } = useReasoning();

    return (
      <CollapsibleTrigger
        className={cn(
          /* The heading register (owner round 4, 2026-10-05): the small
             mono caps of the card eyebrows — matching YOUR THINKING, whose
             rail offsets it by exactly the one-character difference. */
          "flex w-full items-center gap-2 text-muted-foreground text-xs font-medium uppercase tracking-wide transition-colors hover:text-foreground",
          className
        )}
        {...props}
        /* FOCUS HYGIENE (owner, keyboard round 2026-10-10): a pointer click
           on the thinking toggle must not leave focus here — the learner's
           next Enter submits, it must not re-toggle. Radix composes this
           with its own toggle handler. */
        onClick={(e) => blurAfterPointerClick(e)}
      >
        {children ?? (
          <>
            {/* The working-state grammar (owner, streaming round
                2026-10-01): the Braille spinner replaces the brain icon
                WHILE STREAMING ONLY — motion is the signal, so a finished
                row carries no icon at all, just text + chevron. Size:
                the component default (h-3) — IDENTICAL to the placeholder
                spinner (owner, 2026-10-02): the handoff between the two
                states must be visually seamless, one size everywhere. */}
            {isStreaming && <BrailleSpinner label={t("graph.thinking2")} />}
            {getThinkingMessage ? getThinkingMessage(isStreaming) : defaultGetThinkingMessage(isStreaming, t)}
            <ChevronDownIcon
              className={cn(
                "size-4 transition-transform",
                isOpen ? "rotate-180" : "rotate-0"
              )}
            />
          </>
        )}
      </CollapsibleTrigger>
    );
  }
);

export type ReasoningContentProps = ComponentProps<
  typeof CollapsibleContent
> & {
  children: string;
};

// Shares message.tsx's Streamdown config (math delimiters, dark mermaid,
// remark-breaks) — reasoning renders the same contract as message text.

function hashReasoningKey(text: string, locale: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `lh:thinking-tx:v2:${locale}:${(h >>> 0).toString(16)}:${text.length}`;
}

export function reasoningNeedsTranslation(text: string, locale: "en" | "zh-CN"): boolean {
  const sample = text.replace(/`[^`]*`/g, " ").replace(/\$[^$]*\$/g, " ");
  const cjk = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  if (locale === "zh-CN") return latin >= 35 && cjk < latin * 0.35;
  return cjk >= 20 && latin < cjk * 0.8;
}

export const ReasoningContent = memo(
  ({ className, children, ...props }: ReasoningContentProps) => {
    const { locale } = useI18n();
    const { isOpen, isStreaming } = useReasoning();
    const [translated, setTranslated] = useState<string | null>(null);
    const [translating, setTranslating] = useState(false);
    const [showOriginal, setShowOriginal] = useState(false);
    const [translationError, setTranslationError] = useState(false);
    const [retry, setRetry] = useState(0);
    const [progress, setProgress] = useState({ done: 0, total: 0 });
    const t = useT();

    const needsTx = useMemo(
      () => !isStreaming && typeof children === "string" && reasoningNeedsTranslation(children, locale),
      [children, isStreaming, locale],
    );

    useEffect(() => {
      setShowOriginal(false);
      setTranslationError(false);
      setTranslated(null);
      if (!needsTx || !isOpen || typeof children !== "string") return;
      const storageKey = hashReasoningKey(children, locale);
      try {
        const cached = localStorage.getItem(storageKey);
        if (cached) { setTranslated(cached); setTranslating(false); return; }
      } catch { /* Browser storage may be disabled. */ }
      if (typeof fetch === "undefined") return;
      let cancelled = false;
      const chunks = translationChunks(children).filter(chunk => chunk.trim());
      const results: string[] = new Array(chunks.length);
      let next = 0, done = 0, failed = false;
      setProgress({ done, total: chunks.length });
      setTranslating(true);
      const worker = async () => {
        while (next < chunks.length && !cancelled && !failed) {
          const index = next++;
          const response = await fetch("/api/translate-thinking", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: chunks[index], targetLocale: locale }),
          });
          if (!response.ok) throw new Error("translation_failed");
          const data = await response.json();
          if (!data.ok || typeof data.translated !== "string" || !data.translated.trim()) throw new Error("translation_empty");
          results[index] = data.translated;
          done++;
          if (!cancelled) setProgress({ done, total: chunks.length });
        }
      };
      // Separate small requests avoid one long wait through the phone's reverse proxy.
      void Promise.all([worker(), worker()]).then(() => {
        if (cancelled) return;
        const text = results.join("\n\n");
        setTranslated(text);
        try { localStorage.setItem(storageKey, text); } catch { /* optional cache */ }
      }).catch(() => {
        failed = true;
        if (!cancelled) setTranslationError(true);
      }).finally(() => { if (!cancelled) setTranslating(false); });
      return () => { cancelled = true; };
    }, [children, isOpen, locale, needsTx, retry]);

    const displayBody = needsTx && translated && !showOriginal ? translated : children;

    return (
      <CollapsibleContent
        className={cn(
          "mt-4 text-sm",
          "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 text-muted-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
          className
        )}
        {...props}
      >
        {needsTx && (translating || translated || translationError) && (
          <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground/80">
            {translating && !translated ? (
              <span>{t("main.translationProgress", { done: progress.done, total: progress.total })}</span>
            ) : translated ? (
              <>
                <span>
                  {showOriginal
                    ? locale === "zh-CN" ? "当前显示英文原版思维链" : "Showing original Chinese reasoning"
                    : locale === "zh-CN" ? "已自动译为中文" : "Translated to English"}
                </span>
                <button
                  type="button"
                  onClick={() => setShowOriginal((v) => !v)}
                  className="underline underline-offset-2 transition-colors hover:text-foreground"
                >
                  {showOriginal
                    ? locale === "zh-CN" ? "查看中文译文" : "Show translation"
                    : locale === "zh-CN" ? "查看原文" : "Show original"}
                </button>
              </>
            ) : translationError ? <>
              <span role="status">{t("main.translationFailed")}</span>
              <button type="button" onClick={() => setRetry(n => n + 1)} className="min-h-9 underline underline-offset-2">{t("main.retryTranslation")}</button>
            </> : null}
          </div>
        )}
        <Streamdown components={mdComponents} plugins={streamdownPlugins} rehypePlugins={streamdownRehypePlugins} remend={streamdownRemend}>
          {transformMathDelimiters(displayBody)}
        </Streamdown>
      </CollapsibleContent>
    );
  }
);

Reasoning.displayName = "Reasoning";
ReasoningTrigger.displayName = "ReasoningTrigger";
ReasoningContent.displayName = "ReasoningContent";
