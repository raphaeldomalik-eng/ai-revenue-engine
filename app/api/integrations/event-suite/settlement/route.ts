import { handleRootSettlementRequest } from "../../../../../src/incoming-leads/settlement-receiver";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return handleRootSettlementRequest(request);
}
