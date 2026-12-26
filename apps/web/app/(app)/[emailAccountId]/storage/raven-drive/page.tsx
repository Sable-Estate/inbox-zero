import { Suspense } from "react";
import { RavenDriveScreen } from "./RavenDriveScreen";

export default function RavenDrivePage() {
  return (
    <Suspense>
      <RavenDriveScreen />
    </Suspense>
  );
}
