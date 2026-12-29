// Queries are filled into fixed templates; the only free text that reaches
// them goes through these two escapes.
export function escapeSoql(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

// Inside LIKE, % and _ are wildcards; Salesforce accepts their escapes there
// and nowhere else.
export function escapeSoqlLike(value: string): string {
  return escapeSoql(value).replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// SOSL reserves these signs; they become spaces so words stay separate.
export function escapeSosl(value: string): string {
  return value
    .replace(/[\\&|!(){}[\]^~*:+"'?%_-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SOBJECT = /^[A-Z][A-Za-z]+$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_.]*$/;

export function selectFrom(object: string, fields: string[]): string {
  if (!SOBJECT.test(object) || !fields.every((f) => FIELD.test(f))) {
    throw new Error("Unsafe query part");
  }
  return `SELECT ${fields.join(", ")} FROM ${object}`;
}

export function findByEmailQuery(
  object: string,
  email: string,
  fields = ["Id"],
) {
  return `${selectFrom(object, fields)} WHERE Email = '${escapeSoql(email)}' LIMIT 5`;
}

export function findByNameQuery(
  object: string,
  name: string,
  fields = ["Id"],
  nameField = "Name",
) {
  if (!FIELD.test(nameField)) throw new Error("Unsafe query part");
  return `${selectFrom(object, fields)} WHERE ${nameField} LIKE '%${escapeSoqlLike(name)}%' LIMIT 10`;
}

export function findAccountByDomainQuery(domain: string, fields = ["Id"]) {
  return `${selectFrom("Account", fields)} WHERE Website LIKE '%${escapeSoqlLike(domain)}%' LIMIT 5`;
}

export function relatedQuery(
  object: "Opportunity" | "Case",
  accountId: string,
  fields: string[],
  orderBy: string,
) {
  if (!FIELD.test(orderBy)) throw new Error("Unsafe query part");
  return `${selectFrom(object, fields)} WHERE AccountId = '${escapeSoql(accountId)}' AND IsClosed = false ORDER BY ${orderBy} LIMIT 10`;
}

export function soslQuery(
  words: string,
  returning: Record<string, string[]>,
): string {
  const objects = Object.keys(returning);
  const fields = Object.values(returning).flat();
  if (
    !objects.every((o) => SOBJECT.test(o)) ||
    !fields.every((f) => FIELD.test(f))
  ) {
    throw new Error("Unsafe query part");
  }
  // AND, OR and NOT typed by a person are words to look for, not operators;
  // in double quotes SOSL reads them as plain terms.
  const clean = escapeSosl(words)
    .split(" ")
    .map((word) => (/^(and|or|not)$/i.test(word) ? `"${word}"` : word))
    .join(" ");
  const parts = objects.map((o) => `${o}(${returning[o].join(", ")})`);
  return `FIND {${clean}} IN ALL FIELDS RETURNING ${parts.join(", ")} LIMIT 10`;
}
