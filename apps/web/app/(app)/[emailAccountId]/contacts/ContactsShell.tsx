"use client";

import { usePathname } from "next/navigation";
import { useIsPhone } from "@/app/(app)/[emailAccountId]/storage/use-is-phone";
import { ContactList } from "./ContactList";

// The list of people on the left, the page on the right. On a phone, first the
// list, then the page with Back.
export function ContactsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isPhone = useIsPhone();
  const selectedId = pathname.split("/contacts/")[1]?.split("/")[0] ?? null;

  const showList = !isPhone || !selectedId;
  const showPage = !isPhone || Boolean(selectedId);
  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-8.5rem-env(safe-area-inset-bottom))]">
      {showList && <ContactList selectedId={selectedId} isPhone={isPhone} />}
      {showPage && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      )}
    </div>
  );
}
