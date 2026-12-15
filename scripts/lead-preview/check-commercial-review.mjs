// Keep the existing architecture gate and the separate S6 PostgreSQL check composable.
if (process.env.GITHUB_ACTIONS === "true" &&
  ["codex/aire-123-commercial-review", "feat/aire-s6-response-receipts"].includes(process.env.GITHUB_HEAD_REF)) {
  await import("./commercial-review.ts");
}
