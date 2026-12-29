import { AppLinguiProvider } from "@/providers/AppLinguiProvider";
import { getLocale } from "@/utils/i18n/server";

// The questions use the app's translated strings, in the language chosen in Settings.
export default async function WelcomeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();

  return <AppLinguiProvider locale={locale}>{children}</AppLinguiProvider>;
}
