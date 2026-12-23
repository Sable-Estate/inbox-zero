"use client";

import { useState } from "react";
import useSWR from "swr";
import { useAction } from "next-safe-action/hooks";
import { Trans, useLingui } from "@lingui/react/macro";
import { DownloadIcon, RefreshCwIcon } from "lucide-react";
import { PageWrapper } from "@/components/PageWrapper";
import { PageHeader } from "@/components/PageHeader";
import { LoadingContent } from "@/components/LoadingContent";
import { MutedText } from "@/components/Typography";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastError, toastSuccess } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { syncStorageAction } from "@/utils/actions/storage";
import { getActionErrorMessage } from "@/utils/error";
import { ConnectStorage } from "@/app/(app)/[emailAccountId]/storage/ConnectStorage";
import type { GetStorageFilesResponse } from "@/app/api/user/storage/files/route";

const selectClass =
  "h-9 rounded-md border border-input bg-background px-2 text-sm";

export default function StoragePage() {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [filters, setFilters] = useState({
    query: "",
    type: "",
    source: "",
    modifiedFrom: "",
    modifiedTo: "",
    senderEmail: "",
  });
  const [cursor, setCursor] = useState<string>();

  const queryString = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value),
  ).toString();
  const { data, error, isLoading, mutate } = useSWR<GetStorageFilesResponse>(
    `/api/user/storage/files?${queryString}${cursor ? `&cursor=${cursor}` : ""}`,
  );
  const { execute: sync, isExecuting } = useAction(
    syncStorageAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Storage list updated` });
        mutate();
      },
      onError: ({ error }) =>
        toastError({
          title: t`Could not update the storage list`,
          description: getActionErrorMessage(error),
        }),
    },
  );

  const setFilter = (key: keyof typeof filters, value: string) => {
    setCursor(undefined);
    setFilters((current) => ({ ...current, [key]: value }));
  };

  return (
    <PageWrapper>
      <div className="flex items-center justify-between">
        <PageHeader title={t`Storage`} />
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <a
              href={`/api/user/storage/export?${queryString}`}
              download="storage-files.csv"
            >
              <DownloadIcon className="mr-2 size-4" />
              <Trans>Export CSV</Trans>
            </a>
          </Button>
          <Button onClick={() => sync({})} loading={isExecuting}>
            <RefreshCwIcon className="mr-2 size-4" />
            <Trans>Update list</Trans>
          </Button>
        </div>
      </div>
      <MutedText className="mt-2">
        <Trans>
          Every file across Raven Drive, Google Drive, OneDrive, Dropbox and
          Box. Only file details are kept, never contents. Google Drive
          connected with limited access only shows files Elite made or opened.
        </Trans>
      </MutedText>
      <ConnectStorage onChanged={() => mutate()} />

      <div className="mt-4 flex flex-wrap gap-2">
        <Input
          className="w-56"
          placeholder={t`File name`}
          value={filters.query}
          onChange={(e) => setFilter("query", e.target.value)}
        />
        <Input
          className="w-56"
          placeholder={t`Sender email`}
          value={filters.senderEmail}
          onChange={(e) => setFilter("senderEmail", e.target.value)}
        />
        <select
          className={selectClass}
          aria-label={t`Source`}
          value={filters.source}
          onChange={(e) => setFilter("source", e.target.value)}
        >
          <option value="">{t`All sources`}</option>
          <option value="raven_drive">Raven Drive</option>
          <option value="google">Google Drive</option>
          <option value="microsoft">OneDrive</option>
          <option value="dropbox">Dropbox</option>
          <option value="box">Box</option>
        </select>
        <select
          className={selectClass}
          aria-label={t`Type`}
          value={filters.type}
          onChange={(e) => setFilter("type", e.target.value)}
        >
          <option value="">{t`All types`}</option>
          <option value="pdf">PDF</option>
          <option value="document">{t`Document`}</option>
          <option value="spreadsheet">{t`Spreadsheet`}</option>
          <option value="presentation">{t`Presentation`}</option>
          <option value="image">{t`Image`}</option>
          <option value="other">{t`Other`}</option>
        </select>
        <Input
          type="date"
          className="w-40"
          aria-label={t`Modified from`}
          value={filters.modifiedFrom}
          onChange={(e) => setFilter("modifiedFrom", e.target.value)}
        />
        <Input
          type="date"
          className="w-40"
          aria-label={t`Modified to`}
          value={filters.modifiedTo}
          onChange={(e) => setFilter("modifiedTo", e.target.value)}
        />
      </div>

      <LoadingContent loading={isLoading} error={error}>
        {data && (
          <div className="mt-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <Trans>Source</Trans>
                  </TableHead>
                  <TableHead>
                    <Trans>Name</Trans>
                  </TableHead>
                  <TableHead>
                    <Trans>Folder</Trans>
                  </TableHead>
                  <TableHead>
                    <Trans>Size</Trans>
                  </TableHead>
                  <TableHead>
                    <Trans>Modified</Trans>
                  </TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.files.map((file) => (
                  <TableRow key={file.id}>
                    <TableCell>
                      <Badge variant="outline">{file.sourceLabel}</Badge>
                    </TableCell>
                    <TableCell className="max-w-72 truncate">
                      {file.name}
                    </TableCell>
                    <TableCell className="max-w-56 truncate">
                      {file.folder}
                    </TableCell>
                    <TableCell>{formatSize(file.sizeBytes)}</TableCell>
                    <TableCell>
                      {file.modifiedAt
                        ? new Date(file.modifiedAt).toLocaleDateString()
                        : ""}
                    </TableCell>
                    <TableCell>
                      {file.link && (
                        <a
                          className="text-sm underline"
                          href={file.link}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <Trans>Open</Trans>
                        </a>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {data.files.length === 0 && (
              <MutedText className="mt-4">
                <Trans>
                  No files yet. Connect a drive, then choose Update list.
                </Trans>
              </MutedText>
            )}
            {data.nextCursor && (
              <Button
                className="mt-4"
                variant="outline"
                onClick={() => setCursor(data.nextCursor)}
              >
                <Trans>Next page</Trans>
              </Button>
            )}
          </div>
        )}
      </LoadingContent>
    </PageWrapper>
  );
}

function formatSize(bytes: number | null) {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
