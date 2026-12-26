import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { listPeople } from "@/utils/people/list";

export type GetPeopleResponse = Awaited<ReturnType<typeof getPeople>>;

const query = z.object({
  q: z.string().max(200).optional(),
  cursor: z.string().max(500).optional(),
  automatic: z.enum(["1"]).optional(),
});

export const GET = withAuth("user/people", async (request) => {
  const params = query.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  return NextResponse.json(await getPeople(request.auth.userId, params));
});

function getPeople(userId: string, params: z.infer<typeof query>) {
  return peopleOutcome(() =>
    listPeople(userId, {
      text: params.q,
      cursor: params.cursor,
      automatic: params.automatic === "1",
    }),
  );
}
