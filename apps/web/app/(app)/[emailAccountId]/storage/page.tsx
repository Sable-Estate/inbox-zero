import { Suspense } from "react";
import { FilesScreen } from "./FilesScreen";

export default function StoragePage() {
  return (
    <Suspense>
      <FilesScreen />
    </Suspense>
  );
}
