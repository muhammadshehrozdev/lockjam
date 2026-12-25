"use client";

import type { Report } from "@/engine";
import { compare } from "@/engine/verdict";
import { CopyButton } from "./copy-button";

export function SaferVersion({ report: { yours, safer, rewrite } }: { report: Report }) {
  return (
    <section className="bg-panel py-10" aria-labelledby="safer-title">
      <div className="gutter grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className="min-w-0">
          <h2 id="safer-title" className="text-3xl font-black tracking-tight">
            {safer ? "The safer version" : rewrite.manual.length ? "No safe rewrite for this one" : "Nothing to improve"}
          </h2>
          {safer ? (
            <>
              <p className="mt-2 text-[17px] font-semibold">
                {safer.verdict.headline}. {compare(yours.results.typical, safer.results.typical)}
              </p>
              <ul className="mt-4 list-disc space-y-2 pl-5">
                {rewrite.changes.map((change) => (
                  <li key={change}>{change}</li>
                ))}
              </ul>
              <p className="mt-4">
                {safer.analysis.statements.length > 1 && "Run the statements one by one."}
                {!rewrite.wrapInTransaction && " If your migration tool wraps each file in a transaction, turn that off for this one."}
              </p>
            </>
          ) : (
            !rewrite.manual.length && <p className="mt-2">This migration already avoids long locks.</p>
          )}
          {rewrite.manual.length > 0 && (
            <>
              <h3 className="mt-5 text-lg font-extrabold">What needs your judgement</h3>
              <ul className="mt-2 list-disc space-y-2 pl-5">
                {rewrite.manual.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </>
          )}
        </div>
        {rewrite.sql && (
          <div className="min-w-0">
            <div className="mb-3 flex justify-end">
              <CopyButton getText={() => rewrite.sql!} label="Copy SQL" done="SQL copied" />
            </div>
            <pre
              tabIndex={0}
              aria-label="Safer SQL"
              className="max-h-[34rem] overflow-auto rounded-lg bg-ground p-4 font-mono text-[15px] leading-relaxed"
            >
              {rewrite.sql}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
