#!/usr/bin/env node
// Same engine as the page, for servers and scheduled jobs. No packages needed.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { LIMITS, learn, scoreFile } from "./web/engine/run.js";

const { values: flags, positionals: [file] } = parseArgs({ allowPositionals: true, options: {
  score: { type: "string" }, out: { type: "string" }, target: { type: "string" }, leaving: { type: "string" }, id: { type: "string" },
  window: { type: "string" }, events: { type: "boolean" }, skip: { type: "string", multiple: true }, help: { type: "boolean", short: "h" },
} });
if (!file || flags.help) {
  console.log(`Learns who is about to leave from your file and writes it back with a risk for every customer.

node cli.js customers.csv [options]

  --out scored.csv     where to write the scores (default: <file>-scored.csv)
  --score current.csv  score this file instead, with what was learned from the first
  --target Churn       the column that says who left
  --leaving Yes        the value in it that means they left
  --id customerID      the column that names the customer
  --events             each row is an event (order, payment, visit), not a customer
  --window 90          with --events, days of silence that count as leaving
  --skip Column        leave a column out (repeatable)`);
  process.exit(file ? 0 : 1);
}
const load = async name => { const blob = await fs.openAsBlob(name); return Object.assign(blob, { filename: name, name: path.basename(name) }); };
const say = (stage, detail) => process.stderr.isTTY && process.stderr.write(`\r\x1b[K${stage} ${detail.share === undefined ? JSON.stringify(detail) : Math.round(detail.share * 100) + "%"}`);
const out = flags.out ?? (flags.score ?? file).replace(/(\.csv|\.tsv|\.txt|\.json|\.jsonl|\.xlsx)?(\.gz)?$/i, "-scored.csv");
try {
  const options = { target: flags.target, leaving: flags.leaving, id: flags.id, window: flags.window ? +flags.window : undefined, rowIs: flags.events ? "event" : undefined, skip: flags.skip };
  const lines = fs.openSync(out + ".part", "w"), write = text => fs.writeSync(lines, text);
  const r = await learn(await load(file), options, say, flags.score ? undefined : write, { ...LIMITS, events: 60e6 });
  const scored = flags.score ? await scoreFile(await load(flags.score), r.model, write) : r;
  fs.closeSync(lines);
  fs.renameSync(out + ".part", out);
  const t = r.test, tenth = t.gains[9];
  if (process.stderr.isTTY) process.stderr.write("\r\x1b[K");
  console.log(`${r.file.rows.toLocaleString("en-US")} rows, ${r.file.columns} columns, ${r.seconds.toFixed(1)} s
${r.columns.filter(c => c.status === "removed").map(c => `  removed ${c.name}: ${c.reason}`).join("\n")}
${r.made.map(m => `  built   ${m.name}: ${m.formula}`).join("\n")}
${r.compare.map(c => `  AUC ${c.auc.toFixed(3)}  ${c.name}`).join("\n")}
Tested on ${t.customers.toLocaleString("en-US")} customers it had not seen: AUC ${t.auc.toFixed(3)} ± ${t.error.toFixed(3)}.
Contacting the riskiest 10% reaches ${Math.round(tenth.caught / t.leavers * 100)}% of those who left.
Scored ${scored.counts.scored.toLocaleString("en-US")} customers into ${out}`);
} catch (error) {
  fs.rmSync(out + ".part", { force: true });
  console.error(`\n${error.message}`);
  if (error.facts) console.error(`Columns found: ${error.facts.choices.names.join(", ")}`);
  process.exit(1);
}
