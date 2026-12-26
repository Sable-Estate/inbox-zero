import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getSignedOutRedirect } from "@/utils/devices/signed-out-elsewhere";
import { auth } from "@/utils/auth";
import prisma from "@/utils/prisma";

export async function checkUserOwnsEmailAccount({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const session = await auth();
  const userId = session?.user.id;
  if (!userId) redirect(await getSignedOutRedirect((await cookies()).getAll()));

  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId, userId },
    select: { id: true },
  });

  if (!emailAccount) {
    redirect("/no-access");
  }
}
