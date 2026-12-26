// From an unknown file to a tested churn model and a scored customer list.
// Runs the same in a browser worker and in Node; nothing here touches the network or the page.
import { open } from "./read.js";
import { Sample, describe, findDate, findId, findMoney, findTarget, findTwin, fit, givesAway, human, ideas, plain, profile, read, showDay, strength, uselessReason, valueOf } from "./columns.js";
import { collect, pickWindow, snapshot } from "./events.js";
import { auc, aucError, explainer, predict, random, train } from "./boost.js";

export const LIMITS = { rows: 120000, events: 8e6 };
const TRY = 20000, NOISE = 4, LISTED = 400;
const range = n => Array.from({ length: n }, (_, i) => i);
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const nice = v => Number.isInteger(v) ? v.toLocaleString("en-US") : (+v.toPrecision(3)).toLocaleString("en-US");

/**
 * options (all optional): { rowIs: "customer" | "event", target, leaving, id, date, money, window, use: [], skip: [] }
 * `say(stage, detail)` reports progress. `sink(text)` receives the scored file as CSV.
 */
export async function learn(file, options = {}, say = () => {}, sink = () => {}, limits = LIMITS) {
  const began = performance.now();
  let bytes = 0;
  const source = await open(file, n => { bytes += n; say("read", { share: Math.min(1, bytes / file.size), rows: sample?.seen ?? 0 }); });
  const sample = new Sample(source.header, limits.rows);
  for await (const rows of source.rows()) for (const row of rows) sample.add(row);
  if (sample.size < 50) throw new Error(`This file has only ${sample.size} rows. A model needs at least 200 customers.`);
  say("read", { share: 1, rows: sample.seen });

  const columns = describe(sample), byName = new Map(columns.map(c => [c.name, c]));
  const pick = (name, guess) => name === undefined ? guess : byName.get(name) ?? null;
  const targets = findTarget(columns), id = pick(options.id, findId(columns)), date = pick(options.date, findDate(columns));
  // In a small sample of a long log few customers show up twice, while a customer table never repeats one.
  const repeats = id && id.repeats > 1 + 0.3 * sample.size / sample.seen;
  const rowIs = options.rowIs ?? (repeats && date && !targets.best && options.target === undefined ? "event" : "customer");
  const target = rowIs === "event" ? null : options.target === undefined ? targets.best : targets.options.find(o => o.name === options.target) ?? null;
  const facts = {
    file: { name: file.name, size: file.size, rows: sample.seen, format: source.format, columns: columns.length },
    rowIs, choices: { targets: targets.options.map(({ name, values, leaving }) => ({ name, values, leaving })), names: columns.map(c => c.name), dates: columns.filter(c => c.kind === "date").map(c => c.name), numbers: columns.filter(c => c.kind === "number" && c.distinct > 10).map(c => c.name) },
    preview: range(Math.min(6, sample.size)).map(i => columns.map(c => sample.text(c.at, i))),
  };
  if (rowIs === "event" && (!id || !date)) throw ask("To learn from a log, the file needs a customer ID and a date on every row.", facts);
  if (rowIs === "customer" && !target) throw ask("No column says who left. Choose it below. If each row is an order, payment or visit, choose that instead and silence will count as leaving.", facts);
  say("columns", { columns: columns.length });

  const prepared = rowIs === "event" ? await fromEvents(source, columns, { id, date, options, limits, file, say }) : fromCustomers(sample, columns, { id, target, options });
  const learned = await build(prepared, options, say);
  const { model, table, y, parts } = learned;
  Object.assign(model, prepared.plan, { money: rowIs === "event" ? prepared.money : pick(options.money, findMoney(columns, [target.name]))?.name ?? null, made: new Date().toISOString().slice(0, 10) });

  const report = assess(learned, prepared, facts);
  bytes = 0;
  const scored = await score(rowIs === "event" ? { log: prepared.log } : source, model, sink, share => say("score", { share: share ?? Math.min(1, bytes / file.size) }));
  return { ...facts, ...report, ...scored, model, seconds: (performance.now() - began) / 1000,
    settings: { rowIs, target: target?.name ?? null, leaving: options.leaving ?? target?.leaving ?? null, id: id?.name ?? null, date: date?.name ?? null, money: model.money, window: prepared.plan.window ?? null },
    sampled: rowIs === "event" ? prepared.log.keep : sample.size / sample.seen };
}

function ask(message, facts) { return Object.assign(new Error(message), { facts }); }

/* ---------- Two shapes of file ---------- */

function fromCustomers(sample, columns, { id, target, options }) {
  const chosen = columns.find(c => c.name === target.name), leaving = options.leaving ?? target.leaving, next = random(3);
  const rows = [], y = [], parts = { train: [], valid: [], test: [] };
  for (let i = 0; i < sample.size; i++) {
    const text = (sample.text(chosen.at, i) ?? "").trim();
    if (text === "") continue;
    rows.push(i); y.push(+(text === leaving));
  }
  rows.forEach((_, k) => { const r = next(); parts[r < 0.64 ? "train" : r < 0.8 ? "valid" : "test"].push(k); });
  const left = y.reduce((a, b) => a + b, 0);
  if (rows.length < 200 || left < 25 || rows.length - left < 25) throw new Error(`There is not enough to learn from: ${rows.length} customers with a known outcome, ${left} of them left. A model needs at least 200 customers and 25 who left.`);

  const ready = columns.map(c => {
    if (c === chosen) return { ...c, status: "target", reason: `Says who left (${leaving})` };
    if (c === id) return { ...c, status: "id", reason: "Names the customer, so it is kept for the list but not learned from" };
    const reason = uselessReason(c, sample.size) ?? (givesAway(c.name) ? "Named like the answer, so it was probably filled in afterwards" : null);
    return { ...c, status: reason ? "removed" : "kept", reason };
  });
  const table = { size: rows.length, columns: new Map() };
  for (const c of ready) if (c.status !== "target" && c.status !== "id") { const all = sample.decoded(c); table.columns.set(c.name, rows.map(i => all[i])); }
  const names = id ? sample.decoded({ ...id, kind: "category" }) : null;
  return { table, y: Uint8Array.from(y), parts, columns: ready, group: null, ids: rows.map(i => names?.[i] || `Row ${i + 1}`), plan: { mode: "customer", id: id?.name ?? null, target: target.name, leaving } };
}

async function fromEvents(source, columns, { id, date, options, limits, file, say }) {
  const free = columns.filter(c => c !== id && c !== date && c.missing < 0.5 && c.distinct > 1 && !(options.skip ?? []).includes(c.name));
  const numbers = free.filter(c => c.kind === "number" && c.distinct > 2 && !(c.whole && /\b(id|code|number)$/i.test(human(c.name)))).slice(0, 5), categories = free.filter(c => !numbers.includes(c) && c.kind !== "date").slice(0, 5).map(c => ({ ...c, kind: "category" }));
  const log = await collect(source, { id, date, numbers, categories }, limits.events);
  const window = options.window ?? pickWindow(log), test = log.last - window;
  if (log.last - log.first < window * 3) throw new Error(`The log covers ${log.last - log.first} days. To test ${window} days of silence it needs at least ${window * 3}. Choose a shorter silence or add more history.`);

  // The test starts after every training answer is known, as it would in real use.
  const stops = [];
  for (let day = test - window; day - log.first >= window && stops.length < 5; day -= Math.ceil(window / 2)) stops.push(day);
  const share = Math.min(1, limits.rows / 2 / log.names.length);
  const shots = [...stops, test].map(day => snapshot(log, day, window, true, share)), names = [...shots[0].columns.keys()];
  const table = { size: shots.reduce((s, t) => s + t.who.length, 0), columns: new Map(names.map(name => [name, shots.flatMap(t => t.columns.get(name))])) };
  const y = Uint8Array.from(shots.flatMap(t => t.y)), who = shots.flatMap(t => t.who), first = table.size - shots.at(-1).who.length;
  const parts = { train: [], valid: [], test: [] };
  who.forEach((p, k) => parts[k >= first ? "test" : p * 2654435761 % 4294967296 / 4294967296 < 0.8 ? "train" : "valid"].push(k));
  if (parts.train.length > limits.rows) parts.train = parts.train.filter((_, k) => k % Math.ceil(parts.train.length / limits.rows) === 0);
  const left = parts.test.reduce((s, i) => s + y[i], 0);
  if (parts.train.length < 200 || left < 20 || parts.test.length - left < 20) throw new Error(`Not enough customers to learn from with ${window} days of silence. Try another length or a longer history.`);

  const raw = columns.map(c => {
    if (c === id) return { ...c, status: "id", reason: "Groups the events by customer" };
    if (c === date) return { ...c, status: "kept", reason: "Orders the events in time" };
    const used = [...numbers, ...categories].some(u => u.name === c.name);
    return { ...c, status: used ? "kept" : "removed", reason: used ? "Summed up per customer" : uselessReason(c, 1e9) ?? "Not used from the log" };
  });
  const built = names.map(name => {
    const values = table.columns.get(name), kind = typeof values[0] === "string" ? "category" : "number", seen = new Map();
    for (const v of values) seen.set(v, (seen.get(v) ?? 0) + 1);
    return { name, kind, distinct: seen.size, missing: kind === "number" ? mean(values.map(v => +Number.isNaN(v))) : 0, common: kind === "category" ? [...seen].sort((a, b) => b[1] - a[1]).slice(0, 60) : [], status: "kept", reason: null, derived: true };
  });
  say("columns", { columns: columns.length, customers: log.names.length, window });
  return { table, y, parts, columns: built, raw, group: who, ids: who.map(p => log.names[p]), log, money: names.find(n => n.startsWith("Spend in")) ?? names.find(n => n.startsWith(`${human(findMoney(numbers)?.name ?? "?")} in the last`)) ?? null,
    plan: { mode: "event", id: id.name, date: date.name, numbers: numbers.map(c => c.name), categories: categories.map(c => c.name), window, trainedTo: showDay(test) } };
}

/* ---------- Choosing columns and training ---------- */

async function build({ table, y, parts, columns, group }, options, say) {
  const known = [...parts.train, ...parts.valid], few = known.length > TRY ? known.filter((_, k) => k % Math.ceil(known.length / TRY) === 0) : known;
  const forced = new Set(options.use ?? []), barred = new Set(options.skip ?? []);
  for (const c of columns) {
    if (!table.columns.has(c.name)) continue;
    c.strength = c.distinct ? strength(table.columns.get(c.name), y, few) : 0;
    c.profile = c.distinct && c.distinct < 1000 || c.kind !== "category" ? profile(c, table.columns.get(c.name), y, few) : [];
    if (c.status === "kept" && c.strength > 0.94) { c.status = "removed"; c.reason = "Gives the answer away on its own, so it was probably filled in after they left"; }
    else if (c.status === "kept" && c.strength > 0.8) c.warn = "Unusually strong. Check that you know this before a customer leaves.";
    if (forced.has(c.name)) { c.status = "kept"; c.reason = "Added by you"; }
    if (barred.has(c.name)) { c.status = "removed"; c.reason = "Left out by you"; }
  }
  const seen = [];
  for (const c of columns.filter(c => c.status === "kept").sort((a, b) => b.strength - a.strength)) {
    const twin = forced.has(c.name) ? null : findTwin(table.columns.get(c.name), seen);
    if (twin) { c.status = "removed"; c.reason = `Says the same as ${human(twin).toLowerCase()}`; } else seen.push([c.name, table.columns.get(c.name)]);
  }
  const kept = columns.filter(c => c.status === "kept");
  if (!kept.length) throw new Error("No usable columns are left. Turn one back on, or add a file that says more about each customer.");
  say("clean", { removed: columns.filter(c => c.status === "removed").length, kept: kept.length });

  // Try ideas on three splits of the training customers. The test customers are not touched here.
  const refs = new Map(kept.filter(c => c.kind === "date").map(c => [c.name, table.columns.get(c.name).reduce((m, v) => v > m ? v : m, -Infinity)]));
  const base = kept.map(c => plain(c, refs.get(c.name))), next = random(11), fold = few.map(i => (group ? group[i] * 7919 : i * 31 + 7) % 3);
  const attempt = specs => {
    let loss = 0;
    const gain = new Float64Array(specs.length), noise = [];
    for (let f = 0; f < 3; f++) {
      const inside = few.filter((_, k) => fold[k] !== f), outside = few.filter((_, k) => fold[k] === f), matrix = specs.map(s => fit(s, table, y, inside).values);
      // Shuffled copies of real columns show how useful pure chance looks.
      for (let k = 0; k < NOISE; k++) { const from = matrix[Math.floor(next() * specs.length)], fake = new Float32Array(table.size); for (const i of few) fake[i] = from[few[Math.floor(next() * few.length)]]; matrix.push(fake); }
      const out = train(matrix, y, inside, outside, { rounds: 200, patience: 15, eta: 0.1, seed: f + 1 });
      loss += out.loss / 3;
      specs.forEach((_, s) => { gain[s] += out.gain[s] / 3; });
      noise.push(...out.gain.slice(specs.length));
    }
    return { specs, loss, gain, floor: Math.max(...noise) };
  };
  const all = attempt(base);
  let best = all;
  // Drop everything weaker than chance if that costs nothing, otherwise only the weakest half or quarter.
  const weak = base.map((s, k) => ({ s, gain: all.gain[k] })).filter(w => w.gain <= all.floor && !forced.has(w.s.from[0])).sort((a, b) => a.gain - b.gain).map(w => w.s);
  for (const share of [1, 0.5, 0.25]) {
    const out = weak.slice(0, Math.round(weak.length * share));
    if (!out.length || out.length === base.length) continue;
    const lean = attempt(base.filter(s => !out.includes(s)));
    if (lean.loss > all.loss * 1.002) continue;
    best = lean;
    for (const s of out) { const c = columns.find(c => c.name === s.from[0]); c.status = "removed"; c.reason = "No better at spotting leavers than a shuffled column"; }
    break;
  }
  say("ideas", { trying: 0 });
  const tried = options.plain ? [] : ideas(columns.filter(c => c.status === "kept"));
  let made = [];
  if (tried.length) {
    const race = attempt([...best.specs, ...tried]);
    const ranked = race.specs.map((s, k) => ({ s, gain: race.gain[k] })).filter(r => r.s.made && r.gain > race.floor).sort((a, b) => b.gain - a.gain).map(r => r.s);
    for (const size of [8, 3]) {
      if (ranked.length < (size === 8 ? 1 : 4)) continue;
      const with_ = attempt([...best.specs, ...ranked.slice(0, size)]);
      if (with_.loss < best.loss * 0.999) { best = with_; made = ranked.slice(0, size); break; }
    }
  }
  say("ideas", { trying: tried.length, kept: made.length });

  const depth = parts.train.length > 30000 ? 5 : 4;
  const finish = (specs, onRound) => {
    const ready = specs.map(s => fit(s, table, y, parts.train)), columns = ready.map(r => r.values);
    const fitted = train(columns, y, parts.train, parts.valid, { depth, minChild: parts.train.length > 30000 ? 20 : 4, eta: parts.train.length > 30000 ? 0.1 : 0.05, onRound });
    const model = { base: fitted.base, trees: fitted.trees, width: specs.length, specs: ready.map(r => r.spec) }, scores = new Float64Array(table.size), x = new Float32Array(specs.length);
    for (const i of parts.test) { columns.forEach((c, k) => { x[k] = c[i]; }); scores[i] = predict(model, x); }
    return { model, scores, columns, auc: auc(scores, y, parts.test), losses: fitted.losses };
  };
  const final = finish(best.specs, (trees, loss) => trees % 5 || say("train", { trees, loss }));
  const everything = best === all ? final : finish(base);
  say("test", { customers: parts.test.length });

  // The best a single column does alone, learned on training customers and checked on the test ones.
  const top = [...kept].sort((a, b) => b.strength - a.strength)[0], alone = finish([plain(top, refs.get(top.name))]);
  final.model.columns = columns.filter(c => final.model.specs.some(s => s.from.includes(c.name))).map(({ name, kind, comma, order, common, distinct }) => ({ name, kind, comma, order, options: kind === "category" ? common.map(([v]) => v) : null, distinct }));
  return { ...final, table, y, parts, columns, matrix: final.columns, made, tried: tried.length, compare: [{ name: `Best single column (${human(top.name).toLowerCase()})`, auc: alone.auc }, { name: group ? "Everything built from the log" : "All your columns as they come", auc: everything.auc, columns: base.length }, { name: "After cleaning and building", auc: final.auc, columns: best.specs.length }], few };
}

/* ---------- Checking it on customers it never saw ---------- */

function assess({ model, scores, table, y, parts, columns, matrix, made, tried, compare, few, auc: reached }, { ids, raw, log, money }, facts) {
  const rows = parts.test, ranked = [...rows].sort((a, b) => scores[b] - scores[a]), leavers = rows.reduce((s, i) => s + y[i], 0);
  const cash = money ?? findMoney(columns)?.name, value = i => { const v = table.columns.get(cash)?.[i]; return v > 0 ? v : 0; };
  const gains = [];
  let caught = 0, worth = 0, k = 0;
  for (let share = 1; share <= 100; share++) {
    const stop = Math.round(rows.length * share / 100);
    for (; k < stop; k++) if (y[ranked[k]]) { caught++; worth += value(ranked[k]); }
    gains.push({ contacted: k, caught, worth });
  }
  const calibration = range(10).map(g => { const part = ranked.slice(Math.round((9 - g) * ranked.length / 10), Math.round((10 - g) * ranked.length / 10)); return { predicted: mean(part.map(i => scores[i])), actual: mean(part.map(i => y[i])) }; });
  model.cuts = range(9).map(g => scores[ranked[Math.min(ranked.length - 1, Math.round((g + 1) * ranked.length / 10))]]);

  const why = explainer(model), some = rows.filter((_, i) => i % Math.ceil(rows.length / 1500) === 0), weight = new Float64Array(model.width), x = new Float32Array(model.width);
  for (const i of some) { matrix.forEach((c, f) => { x[f] = c[i]; }); why(x).forEach((v, f) => { if (f < model.width) weight[f] += Math.abs(v) / some.length; }); }
  const sum = weight.reduce((a, b) => a + b, 0) || 1;
  const drivers = model.specs.map((s, f) => {
    const c = columns.find(c => c.name === s.from[0]);
    return { name: s.name, share: weight[f] / sum, made: !!s.made, formula: s.formula, profile: s.made ? profile({ kind: s.op === "rate" ? "category" : "number" }, s.op === "rate" ? pairText(s, table) : matrix[f], y, few) : c.profile };
  }).sort((a, b) => b.share - a.share);

  const next = random(5), mixed = rows.map(i => [next(), i]).sort((a, b) => a[0] - b[0]).map(p => p[1]), leave = mixed.filter(i => y[i]), stay = mixed.filter(i => !y[i]);
  const show = [...new Set(drivers.flatMap(d => model.specs.find(s => s.name === d.name).from))].slice(0, 6), values = i => Object.fromEntries(model.columns.map(c => [c.name, table.columns.get(c.name)[i]]));
  const strip = ({ common, ...c }) => ({ ...c, examples: common?.slice(0, 3).map(([v]) => v) ?? [] });
  return {
    columns: (raw ?? columns).map(strip), derived: raw ? columns.map(strip) : [],
    made: made.map(s => ({ name: s.name, formula: s.formula, share: drivers.find(d => d.name === s.name).share })), tried,
    test: { customers: rows.length, leavers, auc: reached, error: aucError(reached, leavers, rows.length - leavers), gains, calibration, money: cash ?? null, learnedFrom: parts.train.length + parts.valid.length, day: log ? showDay(log.last - model.window || log.last) : null },
    compare, drivers, crowd: mixed.slice(0, 2640).map(i => [Math.round(scores[i] * 1e4), y[i], ids[i]]),
    duels: range(Math.min(40, leave.length, stay.length)).map(i => (next() < 0.5 ? [leave[i], stay[i]] : [stay[i], leave[i]]).map(r => ({ risk: scores[r], left: y[r], values: values(r) }))), show,
  };
}
const pairText = (s, table) => range(table.size).map(i => s.from.map(n => table.columns.get(n)[i] || "Blank").join(" + "));

/* ---------- Scoring ---------- */

/** One feature in words, such as "Contract: Month-to-month". */
export function say(spec, get, value) {
  if (spec.op === "rate") return `${spec.name}: ${spec.from.map(n => get(n) || "blank").join(" + ")}`;
  return `${spec.name}: ${Number.isNaN(value) ? "blank" : nice(value)}`;
}
export function features(model, get, x = new Float32Array(model.width)) {
  model.specs.forEach((s, f) => { x[f] = valueOf(s, get); });
  return x;
}

const quote = (s, separator) => { s = String(s ?? ""); return s.includes(separator) || s.includes('"') || s.includes("\n") || s.includes("\r") ? `"${s.replaceAll('"', '""')}"` : s; };
const ADDED = ["churn_risk", "risk_group", "reason_1", "reason_2", "reason_3"];

/** Scores every customer in an open file (or a collected log) and writes the file back with the risk added. */
export async function score(source, model, sink = () => {}, progress = () => {}) {
  const why = explainer(model), x = new Float32Array(model.width), counts = { scored: 0, here: 0, high: 0, bands: new Array(10).fill(0) };
  let list = [], bar = -1;
  const judge = (id, get, left) => {
    features(model, get, x);
    const risk = predict(model, x), group = 1 + model.cuts.filter(c => risk < c).length;
    counts.scored++;
    if (!left) {
      counts.here++; counts.bands[group - 1]++; if (group === 1) counts.high++;
      if (risk > bar) list.push({ id, risk, group, values: Object.fromEntries(model.columns.map(c => [c.name, get(c.name)])) });
      if (list.length > LISTED * 6) { list = list.sort((a, b) => b.risk - a.risk).slice(0, LISTED); bar = list.at(-1).risk; }
    }
    // Reasons take the longest, so they are written for the riskiest tenth only.
    const reasons = group > 1 ? [] : [...why(x).subarray(0, model.width)].map((v, f) => [v, f]).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]).slice(0, 3).map(([, f]) => say(model.specs[f], get, x[f]));
    return [risk.toFixed(4), group, reasons[0] ?? "", reasons[1] ?? "", reasons[2] ?? ""];
  };

  if (model.mode === "event") {
    const log = source.log ?? await relog(source, model), shot = snapshot(log, log.last, model.window, false), names = [...shot.columns.keys()];
    let at = 0;
    const get = name => shot.columns.get(name)[at], cols = names.map(n => shot.columns.get(n));
    if (!shot.who.length) throw new Error("No customer in this file was active recently enough to score.");
    sink([model.id, ...ADDED, ...names].map(v => quote(v, ",")).join(",") + "\n");
    let out = "";
    for (; at < shot.who.length; at++) {
      out += [log.names[shot.who[at]], ...judge(log.names[shot.who[at]], get, false), ...cols.map(c => typeof c[at] === "number" ? Number.isNaN(c[at]) ? "" : +c[at].toFixed(3) : c[at])].map(v => quote(v, ",")).join(",") + "\n";
      if (out.length > 1e6) { sink(out); out = ""; progress(at / shot.who.length); }
    }
    sink(out);
    counts.day = showDay(log.last);
  } else {
    const at = new Map(source.header.map((h, i) => [h, i])), missing = model.columns.filter(c => !at.has(c.name)).map(c => c.name);
    if (missing.length) throw new Error(`This file is missing ${missing.length === 1 ? "a column" : "columns"} the model needs: ${missing.join(", ")}.`);
    const idAt = at.get(model.id), leftAt = at.get(model.target), values = new Map(), get = name => values.get(name), separator = source.separator;
    sink([...source.header, ...ADDED].map(v => quote(v, separator)).join(separator) + "\n");
    for await (const rows of source.rows()) {
      let out = "";
      for (const row of rows) {
        for (const c of model.columns) values.set(c.name, read(c, row[at.get(c.name)]));
        const added = judge(row[idAt]?.trim() || `Row ${counts.scored + 1}`, get, leftAt !== undefined && (row[leftAt] ?? "").trim() === model.leaving);
        out += [...source.header.map((_, i) => row[i]), ...added].map(v => quote(v, separator)).join(separator) + "\n";
      }
      sink(out);
      progress();
    }
  }
  progress(1);
  return { counts, customers: list.sort((a, b) => b.risk - a.risk).slice(0, LISTED) };
}

async function relog(source, model) {
  const need = [model.id, model.date, ...model.numbers, ...model.categories], missing = need.filter(n => !source.header.includes(n));
  if (missing.length) throw new Error(`This file is missing columns the model needs: ${missing.join(", ")}.`);
  const sample = new Sample(source.header, 20000);
  for await (const rows of source.rows()) { for (const row of rows) sample.add(row); if (sample.seen > 20000) break; }
  const columns = new Map(describe(sample).map(c => [c.name, c])), of = n => columns.get(n);
  return collect(source, { id: of(model.id), date: of(model.date), numbers: model.numbers.map(n => ({ ...of(n), kind: "number" })), categories: model.categories.map(n => ({ ...of(n), kind: "category" })) }, LIMITS.events);
}

/** Scores a new file with a model learned earlier. */
export async function scoreFile(file, model, sink, progress) { return score(await open(file), model, sink, progress); }
