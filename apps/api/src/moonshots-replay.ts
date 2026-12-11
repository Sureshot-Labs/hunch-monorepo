import { readFileSync } from "node:fs";
import { replaySql, replayReport } from "./services/moonshots-replay.js";

// No connection configuration, production writes, model requests or publication.
const [mode, extra] = process.argv.slice(2);
if (!extra && mode?.startsWith("--as-of="))
  console.log(replaySql(mode.slice(8)));
else if (!extra && mode === "--report") {
  const rows = replayReport(readFileSync(0, "utf8").split("\n"));
  for (const row of rows) console.log(JSON.stringify(row));
  console.error(
    JSON.stringify({
      sideHours: rows.length,
      uniqueTokens: new Set(rows.map((r) => r.token)).size,
      capped: rows.some((r) => r.capped),
      spikes: rows.filter((r) => r.classification === "spike").length,
      unknown: rows.filter((r) => r.classification === "unknown").length,
    }),
  );
} else
  throw Error(
    "Use --as-of=YYYY-MM-DDTHH:00:00Z to print SQL or --report with JSON lines on stdin",
  );
