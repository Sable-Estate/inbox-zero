import { NextResponse } from "next/server";
import { SafeError } from "@/utils/error";
import { withEmailAccount } from "@/utils/middleware";
import { getSavedOutput } from "@/utils/outputs/get-output";

export type GetOutputResponse = Awaited<ReturnType<typeof getSavedOutput>>;

export const GET = withEmailAccount(
  "user/outputs/[outputId]",
  async (request, { params }) => {
    const { userId } = request.auth;
    const { outputId } = await params;
    const output = await getSavedOutput({ userId, outputId });
    if (!output) throw new SafeError("Output not found.");
    return NextResponse.json(output);
  },
);
