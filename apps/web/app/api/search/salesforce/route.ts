import { NextResponse } from "next/server";
import { searchSalesforce } from "@/utils/crm/search";
import { MAX_CRM_QUERY_LENGTH } from "@/utils/crm/types";
import { withAuth } from "@/utils/middleware";

export type GetSalesforceSearchResponse = Awaited<
  ReturnType<typeof searchSalesforce>
>;

export const GET = withAuth("search/salesforce", async (request) => {
  const text = new URL(request.url).searchParams.get("text")?.trim() ?? "";
  if (!text) return NextResponse.json({ status: "none" });
  if (text.length > MAX_CRM_QUERY_LENGTH) {
    return NextResponse.json(
      { error: `Search text is limited to ${MAX_CRM_QUERY_LENGTH} characters` },
      { status: 400 },
    );
  }
  return NextResponse.json(await searchSalesforce(request.auth.userId, text));
});
