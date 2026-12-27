// The only place the viewer reads the server's contract from; types only, so
// nothing of the server is part of the built file.
export type {
  MailAttachment,
  MailMessage,
  ViewerFileChunk,
  ViewerFileEntry,
  ViewerFilesPage,
  ViewerInboxPage,
  ViewerInboxThread,
  ViewerLaunch,
  ViewerListPage,
  ViewerPlace,
  ViewerRow,
  ViewerShare,
  ViewerTodayPage,
  ViewerTodayRow,
} from "../../../apps/web/utils/mcp/mail-client-contract";
