import { HowItWorks } from "@/components/how-it-works";
import { Simulator } from "@/components/simulator";
import { createReport } from "@/engine";
import { loadParser, parseSql } from "@/engine/parse";
import type { ParsedStatement } from "@/engine/types";
import { EXAMPLES, settingsFor } from "@/lib/examples";

/**
 * Parses the examples while the site is built, so the page opens with a real
 * result instead of waiting for the parser to download.
 */
async function parseExamples(): Promise<Record<string, ParsedStatement[]>> {
  await loadParser();
  const parsed: Record<string, ParsedStatement[]> = {};
  const parse = (sql: string) => {
    const outcome = parseSql(sql);
    if (!outcome.ok) throw new Error(`Example does not parse: ${outcome.message}\n${sql}`);
    return (parsed[sql] = outcome.statements);
  };
  for (const example of EXAMPLES) createReport(parse(example.sql), settingsFor(example), parse);
  return parsed;
}

export default async function Page() {
  return (
    <>
      <Simulator preparsed={await parseExamples()} />
      <HowItWorks />
    </>
  );
}
