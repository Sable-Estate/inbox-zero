import { auth } from "@/utils/auth";
import { cookies } from "next/headers";
import { getSignedOutRedirect } from "@/utils/devices/signed-out-elsewhere";
import { redirect } from "next/navigation";
import prisma from "@/utils/prisma";
import { prefixPath } from "@/utils/path";

export default async function OrganizationPage({
  params,
}: {
  params: Promise<{ emailAccountId: string }>;
}) {
  const { emailAccountId } = await params;

  const session = await auth();
  const userId = session?.user.id;
  if (!userId) redirect(await getSignedOutRedirect((await cookies()).getAll()));

  const member = await prisma.member.findFirst({
    where: { emailAccountId, emailAccount: { userId } },
    select: { organizationId: true },
  });

  if (!member) {
    redirect(prefixPath(emailAccountId, "/organization/create"));
  }

  redirect(`/organization/${member.organizationId}`);
}
