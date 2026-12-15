import { execFileSync } from "node:child_process";
// Keep the existing architecture gate and the separate S6 PostgreSQL check composable.
if (process.env.GITHUB_ACTIONS === "true" &&
  ["codex/aire-123-commercial-review", "feat/aire-s6-response-receipts"].includes(process.env.GITHUB_HEAD_REF)) {
  await import("./commercial-review.ts");
}

if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_HEAD_REF==="codex/aire-s9-overview-priority") {
  await import("./overview-priority.ts");
}

if(process.env.GITHUB_ACTIONS==="true" && process.env.GITHUB_HEAD_REF==="codex/aire-123-qualification"){
  execFileSync("pg_virtualenv",[process.execPath,"scripts/lead-preview/qualification-contention.ts"],{stdio:"inherit"});
  await import("./qualification.ts");
}

if(process.env.GITHUB_ACTIONS==="true" && process.env.GITHUB_HEAD_REF==="codex/aire-123-outcome-handoff"){
  await import("./qualification.ts");
}

if(process.env.GITHUB_ACTIONS==="true" && process.env.GITHUB_HEAD_REF==="codex/aire-s9-review-integrity"){
  execFileSync("pg_virtualenv",[process.execPath,"scripts/lead-preview/workspace-review.ts"],{stdio:"inherit"});
}

if(process.env.GITHUB_ACTIONS==="true" && process.env.GITHUB_HEAD_REF==="codex/aire-123-workforce-queue"){
  await import("./qualification.ts");
}

if(process.env.GITHUB_ACTIONS==="true" && process.env.GITHUB_HEAD_REF==="codex/aire-123-opportunity-evidence"){
  await import("./qualification.ts");
}

if(process.env.GITHUB_ACTIONS==="true" && ["codex/aire-123-commercial-learning","codex/aire-123-commercial-value","codex/aire-123-run-inspection","codex/aire-123-supervised-review"].includes(process.env.GITHUB_HEAD_REF)){
  await import("./commercial-learning.ts");
}
