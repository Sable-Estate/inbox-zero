import Image from "next/image";
import { BRAND_LOGO_URL, BRAND_NAME } from "@/utils/branding";
import { cn } from "@/utils";

interface LogoProps {
  /** Text size and colour for the name. */
  className?: string;
  /** Size of the configured picture, used instead of `className`. */
  imageClassName?: string;
}

export function Logo({ className, imageClassName }: LogoProps) {
  if (BRAND_LOGO_URL) {
    return (
      <Image
        src={BRAND_LOGO_URL}
        alt={`${BRAND_NAME} logo`}
        width={209}
        height={25}
        className={imageClassName}
        unoptimized
      />
    );
  }

  return (
    <span className={cn("font-title font-semibold tracking-tight", className)}>
      {BRAND_NAME}
    </span>
  );
}
