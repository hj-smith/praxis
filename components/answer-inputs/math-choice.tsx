"use client";
import { Popover } from "radix-ui";
import { ChevronDownIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
/** Native option elements cannot render KaTeX. Keep the chosen value and popup on the same renderer. */
export function MathChoice({
  id,
  label,
  placeholder,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  options: { value: string; label: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          id={id}
          type="button"
          aria-label={label}
          disabled={disabled}
          className="lh-field flex min-h-11 w-full min-w-0 items-center justify-between gap-2 text-left text-sm"
        >
          <span className="min-w-0 flex-1 break-words">
            {value ? (
              <ToolContentResponse>
                {options.find((option) => option.value === value)?.label ??
                  value}
              </ToolContentResponse>
            ) : (
              placeholder
            )}
          </span>
          <ChevronDownIcon className="size-4 shrink-0" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="start"
          collisionPadding={12}
          sideOffset={6}
          className="z-[80] max-h-[min(60dvh,var(--radix-popover-content-available-height))] w-[min(28rem,calc(100vw-1.5rem))] overflow-y-auto rounded-md border bg-card p-1 text-foreground shadow-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement)
              ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
              ?.focus();
          }}
        >
          <div role="listbox" aria-label={label}>
            {options.map((option) => (
              <Popover.Close asChild key={option.value}>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === option.value}
                  disabled={option.disabled}
                  onClick={() => onChange(option.value)}
                  onKeyDown={(event) => {
                    if (
                      !["ArrowDown", "ArrowUp", "Home", "End"].includes(
                        event.key,
                      )
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rows = Array.from(
                      event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                        "button:not(:disabled)",
                      ),
                    );
                    const index = rows.indexOf(event.currentTarget);
                    rows[
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? rows.length - 1
                          : (index +
                              (event.key === "ArrowDown" ? 1 : -1) +
                              rows.length) %
                            rows.length
                    ]?.focus();
                  }}
                  className="min-h-11 w-full rounded-sm px-3 py-2 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
                >
                  <ToolContentResponse>{option.label}</ToolContentResponse>
                </button>
              </Popover.Close>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
