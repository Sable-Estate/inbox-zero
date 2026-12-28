export type MigrationChange =
  | { kind: "index"; name: string }
  | { kind: "column"; table: string; column: string }
  | { kind: "table"; table: string };

// Repair step 3 marks a migration applied only when every change it makes is
// in the database, so a statement it cannot check must stop the repair.
export function migrationChanges(sql: string): MigrationChange[] {
  const statements = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  const changes: MigrationChange[] = [];
  for (const statement of statements) {
    const index = statement.match(
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?"([^"]+)"/i,
    );
    if (index) {
      changes.push({ kind: "index", name: index[1] });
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
    throw new Error(
      `repair step 3 cannot tell whether this statement is in the database; extend migrationChanges: ${statement.split("\n")[0]}`,
    );
  }
  if (!changes.length)
    throw new Error(
      "repair step 3 cannot tell what this migration changes; extend migrationChanges",
    );
  return changes;
}
