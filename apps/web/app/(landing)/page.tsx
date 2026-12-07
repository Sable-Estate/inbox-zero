import { redirect } from "next/navigation";

// This deployment has no public marketing page: visitors go straight to sign in.
export default function Home() {
  redirect("/login");
}
