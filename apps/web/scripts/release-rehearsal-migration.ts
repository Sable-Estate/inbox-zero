export type MigrationChange =
  | { kind: "index"; name: string }
  | { kind: "dropped index"; name: string }
  | { kind: "column"; table: string; column: string }
  | { kind: "table"; table: string };

// Repair step 3 marks a migration applied only when every change it makes is
// in the database, so a statement it cannot check must stop the repair.
// Row changes (UPDATE, INSERT, DELETE) cannot be checked on their own. They
// pass only in a file without CONCURRENTLY: Postgres runs such a file, sent as
// one query, in one transaction, so a checked change proves they ran too.
export function migrationChanges(sql: string): MigrationChange[] {
  const statements = splitStatements(sql);
  const concurrent = statements.some((s) => /\bCONCURRENTLY\b/i.test(s));
  const changes: MigrationChange[] = [];
  let guards = 0;
  for (const statement of statements) {
    const index = statement.match(
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?"([^"]+)"/i,
    );
    if (index) {
      changes.push({ kind: "index", name: index[1] });
      continue;
    }
    const dropped = statement.match(
      /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?"([^"]+)"$/i,
    );
    if (dropped) {
      changes.push({ kind: "dropped index", name: dropped[1] });
      continue;
    }
    const table = statement.match(/^CREATE\s+TABLE\s+"([^"]+)"/i);
    if (table) {
      changes.push({ kind: "table", table: table[1] });
      continue;
    }
    const alter = statement.match(/^ALTER\s+TABLE\s+"([^"]+)"\s+([\s\S]+)$/i);
    if (alter) {
      const clauses = alter[2].split(
        /,\s*(?=(?:ADD|DROP|ALTER|RENAME|VALIDATE|SET|OWNER)\b)/i,
      );
      const columns = clauses.map(
        (clause) => clause.match(/^ADD\s+COLUMN\s+"([^"]+)"/i)?.[1],
      );
      if (columns.every((column): column is string => column !== undefined)) {
        for (const column of columns)
          changes.push({ kind: "column", table: alter[1], column });
        continue;
      }
    }
    if (isGuard(statement)) {
      guards++;
      continue;
    }
    if (
      !concurrent &&
      /^(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s/i.test(statement)
    )
      continue;
    throw new Error(
      `repair step 3 cannot tell whether this statement is in the database; extend migrationChanges: ${statement.split("\n")[0]}`,
    );
  }
  if (!changes.length)
    throw new Error(
      `repair step 3 cannot tell what this migration changes${guards ? " (it has only guards)" : ""}; extend migrationChanges`,
    );
  // A missing index is also what the database shows when the index never
  // existed, so it proves the drop only beside a change that can be seen.
  if (changes.every((change) => change.kind === "dropped index"))
    throw new Error(
      "repair step 3 cannot tell whether this migration ran: it only drops indexes; extend migrationChanges",
    );
  return changes;
}

// A DO block that only raises leaves nothing behind, so it needs no check.
function isGuard(statement: string) {
  const body = statement.match(/^DO\s+\$(\w*)\$([\s\S]*)\$\1\$$/i)?.[2];
  return (
    body !== undefined &&
    /\bRAISE\s+EXCEPTION\b/i.test(body) &&
    !/\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|EXECUTE|PERFORM|CALL|COPY|GRANT|REVOKE)\b/i.test(
      body.replace(/'(?:[^']|'')*'/g, "''"),
    )
  );
}

function splitStatements(sql: string) {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    const skip =
      rest.match(/^--[^\n]*/)?.[0].length ??
      rest.match(/^'(?:[^']|'')*'/)?.[0].length ??
      rest.match(/^"[^"]*"/)?.[0].length ??
      dollarQuoted(rest);
    if (skip) {
      if (!rest.startsWith("--")) current += rest.slice(0, skip);
      i += skip;
      continue;
    }
    if (sql[i] === ";") {
      statements.push(current);
      current = "";
    } else {
      current += sql[i];
    }
    i++;
  }
  statements.push(current);
  return statements.map((s) => s.trim()).filter(Boolean);
}

function dollarQuoted(rest: string) {
  const tag = rest.match(/^\$(\w*)\$/)?.[0];
  if (!tag) return;
  const end = rest.indexOf(tag, tag.length);
  if (end < 0) throw new Error(`unterminated ${tag} quote in migration`);
  return end + tag.length;
}
