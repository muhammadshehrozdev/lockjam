"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createReport, DEFAULT_SETTINGS, type Report, type Settings } from "@/engine";
import { parseSql } from "@/engine/parse";
import type { ParsedStatement } from "@/engine/types";
import type { Verdict } from "@/engine/verdict";
import { DEFAULT_EXAMPLE, EXAMPLES, settingsFor, type Example } from "@/lib/examples";
import { Playback } from "@/lib/playback";
import { sharedClock } from "@/lib/road-scene";
import { decodeState, encodeState } from "@/lib/share";
import { useParsedSql, type ParsedSql } from "@/lib/use-parsed-sql";
import { CopyButton } from "./copy-button";
import { Roads } from "./roads";
import { SaferVersion } from "./safer-version";
import { SettingsPanel } from "./settings-panel";
import { SqlEditor } from "./sql-editor";
import { Timeline } from "./timeline";

const REPOSITORY = process.env.NEXT_PUBLIC_REPOSITORY_URL;

type Preparsed = Record<string, ParsedStatement[]>;

export function Simulator({ preparsed }: { preparsed: Preparsed }) {
  const [sql, setSql] = useState(DEFAULT_EXAMPLE.sql);
  const [settings, setSettings] = useState<Settings>(() => settingsFor(DEFAULT_EXAMPLE));
  const [notice, setNotice] = useState("");
  const [playback] = useState(() => new Playback());
  const parsed = useParsedSql(sql, preparsed);
  const { report, message } = useReport(parsed, settings, preparsed);

  const clock = useMemo(
    () => sharedClock([report.yours, report.safer].flatMap((version) => (version ? [version.results.typical] : []))),
    [report],
  );
  usePlaybackControl(playback, report, clock);

  useEffect(() => {
    const open = async () => {
      if (!window.location.hash.startsWith("#v")) return;
      const shared = await decodeState(window.location.hash);
      if (shared) {
        setSql(shared.sql);
        setSettings(shared.settings);
        setNotice("");
      } else {
        setNotice("That link is damaged or incomplete, so this is an example instead.");
      }
    };
    void open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);

  const openExample = (example: Example) => {
    setSql(example.sql);
    setSettings(settingsFor(example));
    setNotice("");
    if (window.location.hash) history.replaceState(null, "", window.location.pathname);
  };

  const makeLink = useCallback(async () => {
    const hash = await encodeState({ sql, settings });
    history.replaceState(null, "", hash);
    return window.location.href;
  }, [sql, settings]);

  return (
    <main>
      <header className="bg-sign text-[#17181a]">
        <div className="gutter flex flex-wrap items-center justify-between gap-x-6 gap-y-1 pt-3">
          <h1 className="flex items-center gap-2.5 text-2xl font-black tracking-tight">
            <Logo />
            LockJam
          </h1>
          <nav className="flex items-center gap-5 font-semibold">
            <a href="#how-it-works" className="py-3 underline-offset-4 hover:underline">
              How it works
            </a>
            {REPOSITORY && (
              <a href={REPOSITORY} className="py-3 underline-offset-4 hover:underline">
                Code
              </a>
            )}
          </nav>
        </div>
        <VerdictText verdict={message ?? report.yours.verdict} notice={notice} />
      </header>

      <Roads report={report} clock={clock} playback={playback} stale={message !== undefined} />

      <section className="gutter grid gap-x-10 gap-y-8 py-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]" aria-label="Your migration">
        <div className="flex min-w-0 flex-col">
          <div className="mb-3 flex min-h-11 items-center justify-between gap-4">
            <h2 className="text-2xl font-extrabold">Your migration</h2>
            <CopyButton getText={makeLink} label="Copy link" done="Link copied" />
          </div>
          <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Examples">
            {EXAMPLES.map((example) => (
              <button
                key={example.id}
                type="button"
                aria-pressed={sql === example.sql}
                onClick={() => openExample(example)}
                className="min-h-11 cursor-pointer rounded-full border border-line px-4 py-1.5 font-semibold hover:border-ink aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-ground"
              >
                {example.name}
              </button>
            ))}
          </div>
          <SqlEditor value={sql} onChange={setSql} />
          <p className="mt-2 text-[15px] text-muted">
            Paste any Postgres migration. It stays in your browser; nothing is uploaded.
          </p>
        </div>
        <SettingsPanel settings={settings} tables={report.yours.analysis.tables} onChange={setSettings} />
      </section>

      <SaferVersion report={report} />
      <Timeline report={report} playback={playback} />
    </main>
  );
}

/** Keeps the last good report on screen while the SQL is being edited. */
function useReport(parsed: ParsedSql, settings: Settings, preparsed: Preparsed): { report: Report; message?: Verdict } {
  const statements = parsed.status === "ready" ? parsed.statements : undefined;
  const [lastGood, setLastGood] = useState<ParsedStatement[]>(preparsed[DEFAULT_EXAMPLE.sql]);
  if (statements && statements.length > 0 && statements !== lastGood) setLastGood(statements);
  const shown = statements?.length ? statements : lastGood;

  const attempt = useMemo(() => {
    const parse = (sql: string) => {
      if (preparsed[sql]) return preparsed[sql];
      const outcome = parseSql(sql);
      if (!outcome.ok) throw new Error(outcome.message);
      return outcome.statements;
    };
    try {
      return { report: createReport(shown, settings, parse) };
    } catch (error) {
      console.error(error);
      return { report: createReport(preparsed[DEFAULT_EXAMPLE.sql], DEFAULT_SETTINGS, parse), broken: true };
    }
  }, [shown, settings, preparsed]);

  return { report: attempt.report, message: explain(parsed, attempt.broken === true) };
}

function explain(parsed: ParsedSql, broken: boolean): Verdict | undefined {
  const last = "The roads below still show the last version that worked.";
  if (parsed.status === "invalid") {
    return { tone: "refused", headline: `Line ${parsed.line} has a syntax error`, detail: `Postgres says: ${parsed.message}. ${last}` };
  }
  if (parsed.status === "offline") {
    return { tone: "refused", headline: "The Postgres parser did not load", detail: `Check your connection, then edit the SQL to try again. ${last}` };
  }
  if (parsed.status === "ready" && parsed.statements.length === 0) {
    return { tone: "brief", headline: "Paste a migration to see what it does", detail: "Or pick one of the examples below." };
  }
  if (broken) {
    return { tone: "refused", headline: "LockJam could not work this one out", detail: "The SQL is valid, but something in it tripped the simulator. The roads below show an example." };
  }
  return undefined;
}

/** Restarts the animation for new SQL, and keeps the current moment when a setting changes. */
function usePlaybackControl(playback: Playback, report: Report, clock: { start: number; end: number }) {
  const shownSql = report.yours.analysis.statements.map((statement) => statement.sql).join(";");
  const previous = useRef<string>(undefined);
  useEffect(() => {
    if (previous.current === shownSql) {
      playback.resize(clock);
      return;
    }
    previous.current = shownSql;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      playback.load(clock, { time: worstMoment(report), play: false });
    } else {
      playback.load(clock, { time: clock.start, play: true });
    }
  }, [playback, report, clock, shownSql]);
  useEffect(() => () => playback.pause(), [playback]);
}

/** Without animation, show the moment just before the longest block ends. */
function worstMoment(report: Report): number {
  const regions = report.yours.results.typical.streams.flatMap((stream) => stream.regions);
  const worst = regions.sort((a, b) => b.until - b.from - (a.until - a.from))[0];
  return worst ? worst.from + (worst.until - worst.from) * 0.98 : 0;
}

function VerdictText({ verdict, notice }: { verdict: Verdict; notice: string }) {
  return (
    <div className="gutter min-h-[11.5rem] pb-6 pt-3 sm:min-h-[10.5rem]" aria-live="polite">
      {notice && <p className="mb-2 font-semibold">{notice}</p>}
      <p data-testid="verdict" className="max-w-[24ch] text-balance text-[clamp(1.9rem,4.4vw,3.25rem)] font-black leading-[1.05] tracking-tight sm:max-w-none">
        {verdict.headline}
      </p>
      <p className="mt-2 max-w-[78ch] text-[17px] font-medium leading-snug">{verdict.detail}</p>
    </div>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 32 32" className="size-8" aria-hidden="true">
      <rect x="3" y="12" width="26" height="9" rx="1.5" fill="#17181a" />
      <path d="M8 12h5l-4 9H4zM18 12h5l-4 9h-5zM28 12h1v7l-1 2h-4z" fill="#fff" />
      <path d="M6 21h3v7H6zM23 21h3v7h-3z" fill="#17181a" />
      <path d="M11 12V9a5 5 0 0 1 10 0v3" fill="none" stroke="#17181a" strokeWidth="3" />
    </svg>
  );
}
