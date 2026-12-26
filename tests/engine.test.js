import assert from "node:assert/strict";
import { openAsBlob, readFileSync } from "node:fs";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { auc, explainer, predict } from "../web/engine/boost.js";
import { collect, snapshot } from "../web/engine/events.js";
import { open } from "../web/engine/read.js";
import { learn, scoreFile } from "../web/engine/run.js";

const here = path => new URL(path, import.meta.url);
const file = (content, name = "x.csv") => Object.assign(new Blob([content]), { name });
const load = async path => Object.assign(await openAsBlob(here(path)), { name: path.split("/").pop() });
const everything = async blob => { const source = await open(blob), rows = []; for await (const batch of source.rows()) rows.push(...batch); return [source.header, ...rows]; };

test("reads the formats companies export", async () => {
  const cases = {
    quotes: ['a,"b, c"\r\n1,"x ""q""\n y"\r\n', [["a", "b, c"], ["1", 'x "q"\n y']]],
    semicolons: ["a;b\n1,5;2\n", [["a", "b"], ["1,5", "2"]]],
    "tabs with a byte order mark": ["\ufeffa\tb\n1\t2", [["a", "b"], ["1", "2"]]],
    "a title line": ["Report 2024\n\na,b\n1,2\n3,4", [["a", "b"], ["1", "2"], ["3", "4"]]],
    windows: [new Uint8Array([0x6e, 0xe9, 0x2c, 0x62, 10, 0x31, 0x2c, 0xe9, 10]), [["né", "b"], ["1", "é"]]],
    gzip: [gzipSync("a,b\n1,2\n"), [["a", "b"], ["1", "2"]]],
    json: ['[{"id":1,"p":{"q":true}},{"id":2}]', [["id", "p.q"], ["1", "true"], ["2", ""]]],
    "json lines": ['{"a":1}\n{"a":2}', [["a"], ["1"], ["2"]]],
  };
  for (const [name, [content, want]] of Object.entries(cases)) assert.deepEqual(await everything(file(content)), want, name);
});

test("reads every sheet of an Excel file, dates included", async () => {
  assert.deepEqual(await everything(await load("clients.xlsx")), [["Client", "Joined", "Fee", "Note"], ["a1", "2024-03-09", "12.5", "x & y"], ["a2", "2023-12-31", "7"], ["a3", "2020-02-29", "1000", "<b>"]]);
});

test("says what is wrong with a file it cannot use", async () => {
  await assert.rejects(everything(file("")), /empty/);
  await assert.rejects(everything(file('a,b\n1,"2\n3,4')), /never closed/);
  await assert.rejects(learn(file("a,b\n1,2\n3,4\n")), /only 2 rows/);
  const plain = "id,height\n" + Array.from({ length: 300 }, (_, i) => `${i},${i % 17}.5`).join("\n");
  await assert.rejects(learn(file(plain)), error => /No column says who left/.test(error.message) && error.facts.choices.names.length === 2);
});

/** 3,000 made-up customers who leave when they pay a lot for little use, with four columns that should not be used. */
function customers() {
  let seed = 1;
  const next = () => (seed = seed * 16807 % 2147483647) / 2147483647, rows = ["Client ID,Fee,Visits,Fee in cents,Region,Coin,Cancel reason,Churned"];
  for (let i = 0; i < 3000; i++) {
    const fee = 10 + Math.floor(next() * 90), visits = 1 + Math.floor(next() * 40), left = next() < 1 / (1 + Math.exp(3 - fee / visits / 3));
    rows.push([`C${10000 + i}`, fee, visits, fee * 100, "EU", next() < 0.5 ? "heads" : "tails", left ? "price" : "", left ? "Yes" : "No"].join());
  }
  return rows.join("\n");
}

test("drops useless columns, builds the one that matters and scores the file", async () => {
  let csv = "";
  const r = await learn(file(customers()), {}, undefined, text => { csv += text; }), reason = name => { const c = r.columns.find(c => c.name === name); return `${c.status}: ${c.reason}`; };
  assert.equal(r.settings.target, "Churned"); assert.equal(r.settings.leaving, "Yes"); assert.equal(r.settings.id, "Client ID");
  assert.match(reason("Region"), /removed: Always the same/);
  assert.match(reason("Fee in cents"), /removed: Says the same as fee/);
  assert.match(reason("Cancel reason"), /removed: /);
  assert.match(reason("Coin"), /removed: No better .* shuffled/);
  assert.ok(r.made.some(m => /Fee ÷ visits|Visits ÷ fee/.test(m.formula)), `built: ${r.made.map(m => m.formula)}`);
  assert.ok(r.test.auc > 0.75 && r.test.auc < 0.95, `AUC ${r.test.auc}`);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 3001);
  assert.ok(lines[0].endsWith("Churned,churn_risk,risk_group,reason_1,reason_2,reason_3"));
  // The same customers in a new file, in another column order and without the answer, get the same risk.
  const fresh = customers().split("\n").map(l => l.split(",").slice(0, 7).reverse().join()).join("\n");
  let again = "";
  await scoreFile(file(fresh), r.model, text => { again += text; });
  assert.deepEqual(again.trim().split("\n").slice(1).map(l => l.split(",")[7]), lines.slice(1).map(l => l.split(",")[8]));
  await assert.rejects(scoreFile(file("Client ID,Fee\n1,2\n"), r.model), /missing .*Visits/);
});

test("a choice made by the user wins", async () => {
  const r = await learn(file(customers()), { use: ["Coin"], skip: ["Visits"] });
  assert.equal(r.columns.find(c => c.name === "Coin").reason, "Added by you");
  assert.ok(r.model.specs.some(s => s.from.includes("Coin")) && !r.model.specs.some(s => s.from.includes("Visits")));
});

test("a log is summed up without looking ahead, and only for people still around", async () => {
  const id = { at: 0, name: "who", kind: "category" }, date = { at: 1, name: "day", kind: "date" }, paid = { at: 2, name: "paid", kind: "number" };
  const make = rows => collect({ rows: async function* () { yield rows; } }, { id, date, numbers: [paid], categories: [] }, 1e6);
  const past = [["a", "2024-01-05", "10"], ["a", "2024-01-20", "30"], ["b", "2023-11-01", "5"], ["c", "2024-01-25", "7"]];
  const before = await make(past), after = await make([...past, ["a", "2024-02-10", "999"], ["b", "2024-02-11", "999"]]), day = Date.parse("2024-01-31") / 864e5;
  const one = snapshot(before, day, 30, true), two = snapshot(after, day, 30, true);
  assert.deepEqual([...one.columns], [...two.columns]);
  assert.deepEqual(two.who.map(p => after.names[p]), ["a", "c"]); // b had been silent for 91 days
  assert.deepEqual(two.y, [0, 1]);
  assert.deepEqual(two.columns.get("Paid in the last 30 days"), [40, 7]);
});

test("the shop log is recognised and beats guessing on a later period", async () => {
  let csv = "", again = "";
  const shop = await load("../web/samples/shop-orders.csv"), r = await learn(shop, {}, undefined, text => { csv += text; });
  assert.equal(r.settings.rowIs, "event"); assert.equal(r.settings.date, "Invoice date");
  assert.ok(r.test.auc > 0.72, `AUC ${r.test.auc}`);
  assert.equal(r.settings.money, "Amount in the last 90 days");
  await scoreFile(shop, r.model, text => { again += text; });
  assert.equal(again, csv);
});

test("scores and reasons match XGBoost and its TreeSHAP on 200 customers", () => {
  const read = path => JSON.parse(readFileSync(here(path))), old = read("../case-study/model.json"), { x, p, shap } = read("../case-study/parity.json");
  const walk = (tree, k = 0) => tree[2][k] < 0 ? tree[1][k] : walk(tree, tree[4][k] ? tree[2][k] : tree[3][k]);
  const model = { trees: old.trees, width: old.features.length, base: old.missing_margin - old.trees.reduce((s, t) => s + walk(t), 0) }, why = explainer(model);
  x.forEach((row, i) => {
    const values = Float32Array.from(row, v => v ?? NaN);
    assert.ok(Math.abs(predict(model, values) - p[i]) < 1e-5, `row ${i}`);
    why(values).forEach((v, j) => assert.ok(Math.abs(v - shap[i][j]) < 1e-3, `row ${i}, feature ${j}: ${v} vs ${shap[i][j]}`));
  });
});

test("AUC counts ties as half", () => assert.equal(auc([0.1, 0.5, 0.5, 0.9], [0, 0, 1, 1], [0, 1, 2, 3]), 0.875));
