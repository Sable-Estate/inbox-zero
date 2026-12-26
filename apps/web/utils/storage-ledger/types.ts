export type StorageSourceName =
  | "raven_drive"
  | "google"
  | "microsoft"
  | "dropbox"
  | "box";

export type LedgerEntry = {
  checksum?: string;
  createdAt?: Date;
  /** The Shared Drive the provider says the file is in; the person's own pass uses it to leave rows of a drive pass alone. */
  driveId?: string;
  fileId: string;
  folderPath?: string;
  mimeType?: string;
  modifiedAt?: Date;
  name: string;
  ownerEmail?: string;
  shared: boolean;
  sizeBytes?: number;
  webUrl?: string;
};

export type PassPage = { deletedIds: string[]; upserts: LedgerEntry[] };

export type PassResult = {
  /** Cursor to resume from next time; null when the source keeps none. */
  cursor: string | null;
  /** True when every live file was listed, so unseen rows can be marked deleted. */
  full: boolean;
};

export type RunSource = (
  cursor: string | null,
  onPage: (page: PassPage) => Promise<void>,
) => Promise<PassResult>;

export class StorageSyncHttpError extends Error {
  readonly status: number;
  /** Start of the provider's error body; never shown to users or stored. */
  readonly detail: string;
  /** The provider's short error reason (Google's `errors[0].reason`), read before the body was cut. */
  readonly reason: string;

  constructor(status: number, message: string, detail = "", reason = "") {
    super(message);
    this.status = status;
    this.detail = detail;
    this.reason = reason;
  }
}
