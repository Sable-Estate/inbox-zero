import { ContactsShell } from "./ContactsShell";

export default function ContactsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <ContactsShell>{children}</ContactsShell>;
}
