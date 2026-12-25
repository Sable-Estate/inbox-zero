import { env } from "@/env";

export function isAdmin({ email }: { email?: string | null }) {
  const address = normalize(email);
  if (!address) return false;
  return env.ADMINS?.some((admin) => normalize(admin) === address) ?? false;
}

function normalize(email?: string | null) {
  return email?.trim().toLowerCase();
}
