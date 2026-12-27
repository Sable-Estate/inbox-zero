import { NextResponse } from "next/server";
import { searchSalesforce } from "@/utils/crm/search";
import { withAuth } from "@/utils/middleware";

export type GetSalesforceSearchResponse = Awaited<
  ReturnType<typeof searchSalesforce>
>;

export const GET = withAuth("search/salesforce", async (request) => {
  const text = new URL(request.url).searchParams.get("text")?.trim() ?? "";
  if (!text) return NextResponse.json({ status: "none" });
  return NextResponse.json(await searchSalesforce(request.auth.userId, text));
});
