"use client";

import { useEffect } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { XIcon } from "lucide-react";
import {
  cancelUpload,
  dismissUpload,
  useUploadJobs,
} from "./raven-drive/upload-client";

export function RavenDriveUploadPanel() {
  const { t } = useLingui();
  const jobs = useUploadJobs();
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (
        jobs.some(
          (job) => job.status === "uploading" || job.status === "hashing",
        )
      )
        event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [jobs]);

  if (jobs.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-40 w-80 rounded-lg border bg-background p-3 shadow-lg">
      <div className="mb-2">
        <strong>
          <Trans>Uploads</Trans>
        </strong>
      </div>
      {jobs.map((job) => (
        <div key={job.id} className="py-1 text-sm">
          <div className="flex justify-between gap-2">
            <span className="truncate">{job.name}</span>
            <span>
              {job.totalFiles > 1
                ? t`${job.completedFiles} of ${job.totalFiles} files`
                : `${job.progress}%`}
            </span>
          </div>
          <progress className="w-full" max={100} value={job.progress} />
          {(job.status === "hashing" || job.status === "uploading") && (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-[44px]"
              onClick={() => cancelUpload(job.id)}
            >
              <Trans>Cancel</Trans>
            </Button>
          )}
          {job.status === "failed" && (
            <Button
              variant="outline"
              size="sm"
              className="min-h-[44px]"
              onClick={job.retry}
            >
              <Trans>Try again</Trans>
            </Button>
          )}
          {(job.status === "failed" || job.status === "cancelled") && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Close upload`}
              className="min-h-[44px] min-w-[44px]"
              onClick={() => dismissUpload(job.id)}
            >
              <XIcon />
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}
