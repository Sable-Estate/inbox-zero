import Link from "next/link";
import { Logo } from "@/components/Logo";
import { BasicFooterLine } from "@/components/layouts/BasicFooterLine";
import { cn } from "@/utils";

const LAYOUT_CLASSNAME = "max-w-6xl mx-auto px-6 lg:px-8 xl:px-0";

export function BasicLayoutShell({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <header className={cn("flex h-16 items-center", LAYOUT_CLASSNAME)}>
        <Link href="/" className="text-gray-900">
          <Logo className="text-xl" imageClassName="h-5 w-auto" />
        </Link>
      </header>
      <main className={cn("isolate", LAYOUT_CLASSNAME)}>{children}</main>
      <BasicFooterLine className={LAYOUT_CLASSNAME} />
    </div>
  );
}
