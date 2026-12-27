import type { ButtonHTMLAttributes, ReactNode } from "react";

export function Button({
  kind = "secondary",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: "primary" | "secondary" | "quiet";
}) {
  return (
    <button
      type="button"
      className={`btn btn-${kind} ${className}`.trim()}
      {...props}
    />
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skeleton" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index} />
      ))}
    </div>
  );
}

export function Notice({
  tone = "info",
  children,
  action,
}: {
  tone?: "info" | "danger";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={`notice notice-${tone}`} role="status">
      <span>{children}</span>
      {action}
    </div>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="section">
      <h2 className="section-title">{title}</h2>
      {children}
    </section>
  );
}

const PATHS: Record<string, string> = {
  today:
    "M12 3v2M12 19v2M5 12H3M21 12h-2M6.3 6.3 7.7 7.7M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  emails: "M4 6h16v12H4zM4 7l8 6 8-6",
  files: "M6 3h8l4 4v14H6zM14 3v4h4",
  messages: "M4 5h16v11H9l-5 4z",
  projects: "M3 7h7l2 2h9v10H3z",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16 16l5 5",
  back: "M15 5l-7 7 7 7",
  open: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  reply: "M10 8V4L3 11l7 7v-4c6 0 9 2 11 6-1-7-5-12-11-12Z",
  archive: "M3 5h18v4H3zM5 9v10h14V9M10 13h4",
  mail: "M4 6h16v12H4zM4 7l8 6 8-6",
  attach: "M20 11l-8 8a5 5 0 0 1-7-7l9-9a3 3 0 0 1 4 4l-9 9a1 1 0 0 1-2-2l8-8",
  folder: "M3 7h7l2 2h9v10H3z",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  plus: "M12 5v14M5 12h14",
};

export function Icon({ name }: { name: keyof typeof PATHS | string }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name] ?? PATHS.file} />
    </svg>
  );
}
