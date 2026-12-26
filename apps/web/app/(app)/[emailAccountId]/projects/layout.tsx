import { ProjectsShell } from "./ProjectsShell";

export default function ProjectsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <ProjectsShell>{children}</ProjectsShell>;
}
