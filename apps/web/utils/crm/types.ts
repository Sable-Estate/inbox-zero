// What a person or an AI app may ask Salesforce for in one lookup.
export const MAX_CRM_QUERY_LENGTH = 200;

export type CrmKind = "account" | "contact" | "lead" | "deal" | "case";

export type CrmFieldValue = string | number | boolean | null;

// Only fields this person may see are present; a missing key means hidden.
export type CrmRecord = {
  kind: CrmKind;
  id: string;
  name: string;
  url: string;
  fields: Record<string, CrmFieldValue>;
};

// Reading only. A second maker (another CRM) implements this and nothing else
// in the app changes.
export interface CrmClient {
  findAccountsByDomain(domain: string): Promise<CrmRecord[]>;
  findByEmail(email: string): Promise<CrmRecord[]>;
  findByName(name: string, kinds: CrmKind[]): Promise<CrmRecord[]>;
  listOpenCases(accountId: string): Promise<CrmRecord[]>;
  listOpenDeals(accountId: string): Promise<CrmRecord[]>;
  read(kind: CrmKind, id: string): Promise<CrmRecord | null>;
  search(words: string, kinds: CrmKind[]): Promise<CrmRecord[]>;
}

export class CrmReconnectError extends Error {
  constructor() {
    super("The CRM link needs to be made again");
  }
}

export class CrmBusyError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super("The CRM asked for a pause");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class CrmNotLinkedError extends Error {
  constructor() {
    super("No CRM is linked");
  }
}

export class CrmSlowError extends Error {
  constructor() {
    super("The CRM did not answer in time");
    this.name = "CrmSlowError";
  }
}
