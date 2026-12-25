"use client";

import { useId } from "react";
import { DEFAULT_PROFILE, type Settings } from "@/engine";
import { formatCompact, formatDuration } from "@/engine/format";
import type { TableProfile } from "@/engine/types";

const ROWS = [1e4, 1e5, 1e6, 5e6, 1e7, 2e7, 5e7, 1e8, 2e8, 5e8, 1e9];
const RATES = [0, 1, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
const SLOW_QUERIES = [0, 1, 2, 5, 10, 20, 30, 60, 120, 300];
const CONNECTIONS = [10, 20, 50, 100, 200, 500, 1000];
const ROW_BYTES = [50, 100, 200, 500, 1000, 2000, 5000];
const INDEXES = [0, 1, 2, 3, 4, 5, 6, 8, 10, 15];

interface Props {
  settings: Settings;
  tables: string[];
  onChange: (settings: Settings) => void;
}

export function SettingsPanel({ settings, tables, onChange }: Props) {
  const set = (change: Partial<Settings>) => onChange({ ...settings, ...change });
  const setProfile = (table: string, change: Partial<TableProfile>) =>
    set({ profiles: { ...settings.profiles, [table]: { ...(settings.profiles[table] ?? DEFAULT_PROFILE), ...change } } });

  return (
    <div className="min-w-0">
      <h2 className="mb-3 flex min-h-11 items-center text-2xl font-extrabold">Your database</h2>
      {tables.length === 0 && <p className="mb-4 text-muted">This migration does not touch any existing table.</p>}
      {tables.map((table) => {
        const profile = settings.profiles[table] ?? DEFAULT_PROFILE;
        return (
          <fieldset key={table} className="mb-4 border-t border-line pt-3">
            <legend className="float-left mb-1 w-full font-mono text-[17px] font-bold [overflow-wrap:anywhere]">{table}</legend>
            <div className="clear-both">
              <Slider label="Rows" steps={ROWS} value={profile.rows} show={formatCompact} onChange={(rows) => setProfile(table, { rows })} />
              <Slider label="Reads per second" steps={RATES} value={profile.readsPerSecond} show={formatCompact} onChange={(readsPerSecond) => setProfile(table, { readsPerSecond })} />
              <Slider label="Writes per second" steps={RATES} value={profile.writesPerSecond} show={formatCompact} onChange={(writesPerSecond) => setProfile(table, { writesPerSecond })} />
            </div>
          </fieldset>
        );
      })}
      <div className="border-t border-line pt-3">
        <Slider
          label="Slowest query already running"
          steps={SLOW_QUERIES}
          value={settings.slowestQuerySeconds}
          show={(seconds) => (seconds === 0 ? "none" : formatDuration(seconds))}
          onChange={(slowestQuerySeconds) => set({ slowestQuerySeconds })}
        />
        <Slider label="Database connections" steps={CONNECTIONS} value={settings.connections} show={formatCompact} onChange={(connections) => set({ connections })} />
        <Slider label="Indexes on each table" steps={INDEXES} value={settings.indexesPerTable} show={String} onChange={(indexesPerTable) => set({ indexesPerTable })} />
        <Slider label="Average row size" steps={ROW_BYTES} value={settings.rowBytes} show={(bytes) => (bytes < 1000 ? `${bytes} bytes` : `${bytes / 1000} kB`)} onChange={(rowBytes) => set({ rowBytes })} />
        <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3">
          <input
            type="checkbox"
            checked={settings.wrapInTransaction}
            onChange={(event) => set({ wrapInTransaction: event.target.checked })}
            className="size-5 shrink-0 accent-ink"
          />
          <span>My migration tool runs each file in one transaction</span>
        </label>
      </div>
    </div>
  );
}

interface SliderProps {
  label: string;
  steps: number[];
  value: number;
  show: (value: number) => string;
  onChange: (value: number) => void;
}

/** Moves through a list of round values. A value from a shared link may fall between two of them. */
function Slider({ label, steps, value, show, onChange }: SliderProps) {
  const id = useId();
  const nearest = steps.reduce((best, step, index) => (Math.abs(step - value) < Math.abs(steps[best] - value) ? index : best), 0);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_5.5rem]">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="range"
        min={0}
        max={steps.length - 1}
        step={1}
        value={nearest}
        aria-valuetext={show(value)}
        onChange={(event) => onChange(steps[Number(event.target.value)])}
        className="order-last col-span-2 sm:order-none sm:col-span-1"
      />
      <output htmlFor={id} className="text-right font-bold tabular-nums">
        {show(value)}
      </output>
    </div>
  );
}
