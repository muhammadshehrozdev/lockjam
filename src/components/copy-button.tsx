"use client";

import { useEffect, useState } from "react";

interface Props {
  getText: () => string | Promise<string>;
  label: string;
  done: string;
}

export function CopyButton({ getText, label, done }: Props) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(await getText());
      setState("done");
    } catch {
      setState("failed");
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      className="min-h-11 shrink-0 cursor-pointer rounded-md bg-ink px-4 font-bold text-ground hover:opacity-85"
    >
      <span aria-live="polite">{state === "done" ? done : state === "failed" ? "Could not copy" : label}</span>
    </button>
  );
}
