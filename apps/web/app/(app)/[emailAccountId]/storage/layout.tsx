import type { ReactNode } from "react";
import { RavenDriveUploadPanel } from "./RavenDriveUploadPanel";

export default function StorageLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <RavenDriveUploadPanel />
    </>
  );
}
