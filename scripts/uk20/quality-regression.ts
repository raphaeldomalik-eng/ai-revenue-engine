// UK-20 enrichment quality regression test (permanent; owner direction 2026-12-13).
//
// Scores the current venue engine against the preserved, independently inspected ground truth for the
// 20 UK venue websites and fails if any field's completeness or accuracy falls below its floor.
// It reads only retained, write-once captures: no network, providers, database or publication.
//
//   npm run uk20:regression
//   UK20_EVIDENCE_DIR=<dir> npm run uk20:regression
//
// The captures are third-party site copies kept outside the repository (C:\Dev\_uk20-evidence by default).
// Without them the check reports SKIPPED and exits 0 locally; set UK20_REGRESSION_REQUIRED=1 to fail instead.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const evidence = process.env.UK20_EVIDENCE_DIR ?? "C:/Dev/_uk20-evidence/website-truth-20261213";
// Newest capture first; each venue is scored from the first folder that holds it.
const captures = ["captured-20261213g", "captured-20261213f", "captured-20261213e", "captured-20261213d"].map((d) => join(evidence, d));
const receipts = join(evidence, "receipts-20261120");
const floors = JSON.parse(readFileSync(join(here, "benchmark", "floors.json"), "utf8")) as {
  floors: Record<string, { completeness: number; accuracy: number }>; overall: { completeness: number; accuracy: number };
};

if (!existsSync(receipts) || !captures.some((d) => existsSync(d))) {
  console.log(`UK-20 regression SKIPPED: retained evidence not found at ${evidence}`);
  process.exit(process.env.UK20_REGRESSION_REQUIRED === "1" ? 1 : 0);
}

const out = join(mkdtempSync(join(tmpdir(), "uk20-")), "scores.json");
const run = spawnSync(process.execPath, ["--experimental-strip-types", join(here, "website-truth-benchmark.ts"),
  join(here, "benchmark", "ground-truth.json"), receipts, out, "--mode=improved",
  `--amendments=${join(here, "benchmark", "ground-truth-amendments.json")}`, `--captured=${captures.join(",")}`], { encoding: "utf8" });
if (run.status !== 0) { process.stderr.write(run.stderr); process.exit(1); }

const scores = JSON.parse(readFileSync(out, "utf8")) as {
  overall: { completeness: number; accuracy: number };
  cohort: Record<string, { completeness: number | null; accuracy: number | null; missing: number; incorrect: number }>;
};
const failures: string[] = [];
for (const [field, floor] of Object.entries(floors.floors)) {
  const s = scores.cohort[field]!;
  const line = `${field.padEnd(11)} completeness ${s.completeness}% (floor ${floor.completeness}, missing ${s.missing})  accuracy ${s.accuracy}% (floor ${floor.accuracy}, incorrect ${s.incorrect})`;
  console.log(line);
  if ((s.completeness ?? 0) < floor.completeness) failures.push(`${field} completeness ${s.completeness} < ${floor.completeness}`);
  if ((s.accuracy ?? 0) < floor.accuracy) failures.push(`${field} accuracy ${s.accuracy} < ${floor.accuracy}`);
}
console.log(`overall     completeness ${scores.overall.completeness}%  accuracy ${scores.overall.accuracy}%`);
if (scores.overall.completeness < floors.overall.completeness) failures.push(`overall completeness ${scores.overall.completeness} < ${floors.overall.completeness}`);
if (scores.overall.accuracy < floors.overall.accuracy) failures.push(`overall accuracy ${scores.overall.accuracy} < ${floors.overall.accuracy}`);
if (failures.length) { console.error(`UK-20 regression FAILED:\n  ${failures.join("\n  ")}`); process.exit(1); }
console.log("UK-20 regression PASSED");
