import { NextResponse } from "next/server";
import { z } from "zod";
import {
  lookupContactLinkedin,
  type LinkedinLookup,
} from "@/utils/engine/contacts";
import { withEmailAccount } from "@/utils/middleware";

const addresses = z.array(z.string().trim().max(320)).max(20);

export type ContactLinkedinResponse = {
  contacts: Record<string, LinkedinLookup>;
};

export const GET = withEmailAccount(
  "user/contacts/linkedin",
  async (request) => {
    const parsed = addresses.parse(
      new URL(request.url).searchParams.getAll("address"),
    );
    const contacts = await lookupContactLinkedin({
      userId: request.auth.userId,
      addresses: parsed,
    });
    return NextResponse.json({ contacts } satisfies ContactLinkedinResponse);
  },
);
