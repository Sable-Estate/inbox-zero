import { listPlace } from "../../list-place";

export const projects = listPlace({
  id: "projects",
  label: "projects",
  icon: "projects",
  tool: "viewer_projects",
  ravenPath: "/projects",
  emptyKey: "noProjects",
});
