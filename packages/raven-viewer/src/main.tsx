import { createRoot } from "react-dom/client";
import { App } from "./app";
import { connectHost } from "./host";

async function start() {
  const host = await connectHost();
  const root = document.getElementById("root");
  if (root) createRoot(root).render(<App host={host} />);
}

start();
