import type { AddressBookEntry, AddressBookKind } from "@/utils/engine/types";

export type BookRef = { book: string; kind: AddressBookKind };

export type BookPage = {
  entries: AddressBookEntry[];
  removed: string[];
  nextCursor: string | null;
  // Only on the last page.
  token: string | null;
};

export type BookReadFailure =
  | { kind: "expired_token" }
  | { kind: "denied" }
  | { kind: "service_off" }
  | { kind: "gone" }
  | { kind: "limit"; waitMs: number | null };

export class BookReadError extends Error {
  readonly failure: BookReadFailure;
  constructor(failure: BookReadFailure) {
    super(`address book read: ${failure.kind}`);
    this.name = "BookReadError";
    this.failure = failure;
  }
}

// What one provider offers the sync. Only names, addresses and web pages are
// read, nothing else of a contact.
export type BookSource = {
  // The books that may be read now, and the kinds this mailbox has no
  // permission for.
  // `complete: false`: the list of books may be cut short, so a book that is
  // not in it is not taken to be gone.
  discover(known: BookRef[]): Promise<{
    books: BookRef[];
    denied: AddressBookKind[];
    complete?: boolean;
  }>;
  readPage(input: {
    book: BookRef;
    mode: "full" | "changes";
    syncToken: string | null;
    cursor: string | null;
  }): Promise<BookPage>;
  // Changes when the person links again, so that a rest can end.
  grantKey(kind: AddressBookKind): string;
};
