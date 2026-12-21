// The six rows as skynet9's ledger holds them from before routines: the old shape, with a scope and
// no prompt. test/fixtures/briefing-rows.json is the definitions the code seeded then, kept as data.
import { readFileSync } from "node:fs";
import type { Ledger } from "../src/ledger.js";
import type { BriefingDef, SourceDef } from "../src/briefings/types.js";

type OldRow = Omit<BriefingDef, "prompt"> & { scope: string };

export const OLD_ROWS: OldRow[] = JSON.parse(readFileSync(new URL("../../test/fixtures/briefing-rows.json", import.meta.url), "utf8")) as OldRow[];

export const oldRow = (name: string): OldRow => OLD_ROWS.find((row) => row.name === name)!;
export const sourceOf = (id: string): SourceDef => OLD_ROWS.flatMap((row) => row.sources).find((source) => source.id === id)!;

// Writes the rows exactly as the previous release did and says when they were first kept; opening the ledger again migrates them.
export function writeOldRows(ledger: Ledger, seeded: string): void {
  OLD_ROWS.forEach((row, index) => {
    ledger.database.prepare("INSERT INTO briefings (name, position, definition) VALUES (?, ?, ?)").run(row.name, index + 1, JSON.stringify(row));
  });
  ledger.setSetting("briefings_seeded", seeded);
  ledger.migrateRoutines();
}
