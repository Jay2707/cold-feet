// Works out what each column of an unknown table is, and turns columns into model features.
import { auc, random } from "./boost.js";

const BLANK = /^(|na|n\/a|#n\/a|nan|null|none|nil|undefined|-+|\?|\\n)$/i, DAY = 864e5;
const YES = /^(yes|y|true|t|1|1\.0|on)$/i, NO = /^(no|n|false|f|0|0\.0|off)$/i;
const words = name => name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
/** "MonthlyCharges" → "Monthly charges". */
export const human = name => { const w = words(name); return w ? w[0].toUpperCase() + w.slice(1) : name; };
const says = (name, pattern) => pattern.test(words(name));

const LEAVER = /^(1|1\.0|y|yes|true|t|churn(ed)?|exit(ed)?|left|leaver?|gone|lost|inactive|closed|terminated|attrited.*|cancel.*|unsubscribed|lapsed|gekündigt|inaktiv|abgewandert|résilié|parti|inactivo|cancelado|(de )?baja|disdetto|inattivo)\.?$/i;
const TARGET = /\b(churn(ed|er)?|exited|attrition|is lost|has left|left|unsubscribed|cancell?ed|lapsed|terminated)\b/;
const TARGETISH = /\b(status|active|retained|renewed|stayed|closed|subscribed)\b/;
const KEPT = /\b(active|retained|renewed|stayed|subscribed)\b/;
const HINT = /\b(churn|cancell?(ed|ation)?|exit|attrition|leav(e|ing)|left|terminat(ed|ion)|closed|closure|unsubscribe)\b/;
const PERSON = /\b(customer|client|user|member|subscriber|account|msno|buyer|patient|player|contact|household|policy|guest)\b/;
const IDENTIFIER = /\b(id|uuid|guid|key|index|row number|rownumber|phone( number)?|e ?mail|msno|number|no|code)\b/;
const NAMES = /\b(surname|first name|last name|full name|address|ip)\b/;
export const MONEY = /\b(mrr|arpu|revenue|charges?|amount|price|paid|spend|spent|fee|balance|value|cost|payment|sales|total)\b/;

/* ---------- Reading single values ---------- */

export const blank = s => s.length < 10 && BLANK.test(s.trim());

function toNumber(text, comma) {
  let s = text.trim();
  if (!comma && s !== "" && !Number.isNaN(+s)) return +s;
  s = s.replace(/^(?:[A-Z]{1,3}\$|[A-Za-z]{2,3}\.?\s)|[\s$€£¥₹₩%']|\s?[A-Z]{3}$/g, "");
  if (/^\(.*\)$/.test(s)) s = "-" + s.slice(1, -1);
  s = comma ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,(?=\d{3}(\D|$))/g, "");
  return s === "" ? NaN : +s;
}

/** Whole days since 1970, or NaN. `order` says how 03/04/2024 should be read. */
function toDay(text, order) {
  const s = text.trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/);
  if (m) return day(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^((?:19|20)\d\d)(\d\d)(\d\d)$/))) return day(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/))) return day(+m[3] < 100 ? +m[3] + 2000 : +m[3], order === "dmy" ? +m[2] : +m[1], order === "dmy" ? +m[1] : +m[2]);
  if (/[a-z]{3}/i.test(s) && /\d{4}/.test(s)) { const t = Date.parse(/\d:\d/.test(s) ? s : s + " UTC"); return Number.isNaN(t) ? NaN : Math.floor(t / DAY); }
  return NaN;
}
const day = (y, m, d) => m < 1 || m > 12 || d < 1 || d > 31 ? NaN : Math.floor(Date.UTC(y, m - 1, d) / DAY);
export const showDay = d => new Date(d * DAY).toISOString().slice(0, 10);

/** The value of one cell as the model sees it: a number, or text for a category ("" when blank). */
export function read(column, text = "") {
  if (column.kind === "category") return blank(text) ? "" : text.trim();
  if (blank(text)) return NaN;
  return column.kind === "date" ? toDay(text, column.order) : toNumber(text, column.comma);
}

/* ---------- A sample of the file ---------- */

/** Holds up to `limit` rows, a fair random sample once the file is longer, with each distinct text stored once. */
export class Sample {
  constructor(header, limit) {
    this.header = header; this.limit = limit; this.seen = 0; this.next = random(7);
    this.columns = header.map(() => ({ codes: new Uint32Array(limit), values: [], index: new Map(), early: 0 }));
  }
  get size() { return Math.min(this.seen, this.limit); }
  add(row) {
    let at = this.seen++;
    if (at >= this.limit) { at = Math.floor(this.next() * this.seen); if (at >= this.limit) return; }
    for (let j = 0; j < this.columns.length; j++) {
      const c = this.columns[j], text = row[j] ?? "";
      let code = c.index.get(text);
      // Long slices would keep the whole chunk they were cut from in memory, so copy them.
      if (code === undefined) { const own = text.length > 12 ? text.split("").join("") : text; code = c.values.length; c.values.push(own); c.index.set(own, code); }
      c.codes[at] = code;
      if (this.seen <= 50000) c.early = c.values.length;
    }
  }
  text(j, i) { const c = this.columns[j]; return c.values[c.codes[i]]; }
  decoded(column) {
    const { codes, values } = this.columns[column.at], known = values.map(v => read(column, v));
    return Array.from({ length: this.size }, (_, i) => known[codes[i]]);
  }
}

/** Describes every column: its kind, how full it is, how many different values it has. */
export function describe(sample) {
  const n = sample.size;
  return sample.header.map((name, at) => {
    const { codes, values, early } = sample.columns[at], counts = new Uint32Array(values.length);
    for (let i = 0; i < n; i++) counts[codes[i]]++;
    const live = values.map((_, k) => k).filter(k => counts[k]), full = live.filter(k => !blank(values[k])), filled = full.reduce((s, k) => s + counts[k], 0);
    const share = test => { let hit = 0; for (const k of full) if (test(values[k])) hit += counts[k]; return filled ? hit / filled : 0; };
    const column = { name, at, kind: "category", missing: 1 - filled / n, distinct: full.length, repeats: Math.min(n, 50000) / Math.max(1, early) };

    const parts = full.slice(0, 5000).map(k => values[k].trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}(?!\d)/)).filter(Boolean);
    const order = parts.some(m => +m[1] > 12) || !parts.some(m => +m[2] > 12) && parts.length && says(name, /dmy/) ? "dmy" : "mdy";
    const plain = share(v => !Number.isNaN(toNumber(v, false))), commas = plain > 0.97 ? 0 : share(v => !Number.isNaN(toNumber(v, true)));
    const dates = plain > 0.97 && !says(name, /\b(date|day|time|since|until|at|on)\b/) ? 0 : share(v => !Number.isNaN(toDay(v, order)));
    if (dates > 0.9) Object.assign(column, { kind: "date", order });
    else if (Math.max(plain, commas) > 0.95) Object.assign(column, { kind: "number", comma: commas > plain });
    const top = full.sort((a, b) => counts[b] - counts[a]);
    column.common = top.slice(0, 60).map(k => [values[k].trim(), counts[k]]);
    column.top = top.length ? counts[top[0]] / n : 1;
    column.whole = column.kind === "number" && top.slice(0, 2000).every(k => Number.isInteger(toNumber(values[k], column.comma)));
    // Invoice, postal and product numbers are labels made of digits: adding them up means nothing.
    if (column.whole && column.distinct > 50 && !says(name, MONEY) && !says(name, /\b(salary|income|limit|score|population)\b/)) {
      const lengths = new Map();
      for (const k of top.slice(0, 5000)) lengths.set(values[k].trim().length, (lengths.get(values[k].trim().length) ?? 0) + 1);
      const [length, share] = [...lengths].sort((a, b) => b[1] - a[1])[0];
      if (length >= 5 && share > 0.95 * Math.min(top.length, 5000)) column.kind = "category";
    }
    return column;
  });
}

/** Best guess at which column says who left, and which value means it. */
export function findTarget(columns) {
  const options = columns.filter(c => c.distinct >= 2 && c.distinct <= 8 && c.kind !== "date").map(c => {
    const values = c.common.map(([v]) => v), inverted = says(c.name, KEPT) && !says(c.name, TARGET);
    const leaving = inverted ? values.find(v => NO.test(v) || LEAVER.test(v) && !YES.test(v)) : values.find(v => LEAVER.test(v)) ?? values.find(v => /churn|cancel|left|inactive/i.test(v));
    let score = says(c.name, TARGET) ? 4 : says(c.name, TARGETISH) ? 1 : 0;
    if (/^(churn(ed)?|exited|attrition|churn (flag|label|value))$/.test(words(c.name))) score += 3;
    if (c.distinct === 2) score += 2; else score -= 1;
    if (leaving === undefined) score -= 4;
    if (says(c.name, /\b(reason|category|score|type|why)\b/)) score -= 6;
    if (!YES.test(leaving ?? "1") && !inverted) score += 1;
    return { name: c.name, values, leaving: leaving ?? values.at(-1), score };
  }).sort((a, b) => b.score - a.score);
  return { options, best: options[0]?.score >= 4 ? options[0] : null };
}

export function findId(columns) {
  const score = c => (says(c.name, PERSON) ? 4 : 0) + (says(c.name, IDENTIFIER) ? 3 : 0) + (c.distinct > 50 ? 1 : -9) + (c.missing > 0.5 ? -4 : 0) - (says(c.name, MONEY) ? 5 : 0) - (c.kind === "date" ? 9 : 0) - (c.kind === "number" && !c.whole ? 9 : 0);
  const best = [...columns].sort((a, b) => score(b) - score(a))[0];
  return best && score(best) >= 4 ? best : columns.find(c => c.distinct > 100 && c.repeats < 1.001 && c.kind === "category") ?? null;
}

/** The day something happened, rather than a planned or personal date such as an expiry or a birthday. */
export function findDate(columns) {
  const other = c => says(c.name, /\b(expir\w*|end|ends|due|next|until|valid|birth\w*|dob|signup|sign up|join\w*|registered|registration|start|updated|delivery|shipped)\b/);
  return columns.filter(c => c.kind === "date" && c.missing < 0.2).sort((a, b) => other(a) - other(b) || b.distinct - a.distinct)[0] ?? null;
}

export function findMoney(columns, skip = []) {
  const score = c => (says(c.name, /\b(mrr|monthly|arpu|revenue)\b/) ? 3 : 0) + (says(c.name, MONEY) ? 3 : 0) - (says(c.name, /\b(total|balance|extra|refund|refunds|salary|income|lifetime|days|months|count|method)\b/) ? 2 : 0);
  return columns.filter(c => c.kind === "number" && c.distinct > 10 && !skip.includes(c.name) && score(c) > 1).sort((a, b) => score(b) - score(a) || a.name.length - b.name.length)[0] ?? null;
}

/* ---------- Which columns to leave out ---------- */

/** Reasons that need no answers to check: labels, constants, nearly empty, free text. */
export function uselessReason(c, rows) {
  if (c.distinct === 0) return "Empty";
  if (c.distinct === 1 && c.missing < 0.02) return `Always the same value (${c.common[0][0]})`;
  if (c.missing > 0.98) return `Blank for ${Math.round(c.missing * 100)}% of customers`;
  if (c.top > 0.995) return "Almost always the same value";
  const spread = c.distinct / (rows * (1 - c.missing));
  if (spread > 0.95 && rows > 100 && (c.kind === "category" || c.whole && says(c.name, IDENTIFIER))) return "Different for every customer, like an ID";
  if (says(c.name, NAMES) || c.whole && c.distinct > 200 && says(c.name, /\b(id|phone|msno|row ?number|index)\b/)) return "Identifies a person, says nothing about behaviour";
  if (c.kind === "category" && c.distinct > 200 && spread > 0.5) return "Free text, nearly every value is different";
  if (c.kind === "category" && c.common[0]?.[0].length > 80) return "Free text";
  return null;
}
export const givesAway = name => says(name, HINT);

/** A column that repeats an earlier one: same groups under other names, or the same numbers rescaled. */
export function findTwin(values, others) {
  const n = values.length, step = Math.max(1, Math.floor(n / 6000));
  for (const [name, other] of others) {
    if (typeof values[0] !== typeof other[0]) continue;
    if (typeof values[0] === "string") {
      const there = new Map(), back = new Map();
      let same = true;
      for (let i = 0; i < n && same; i += step) {
        const a = values[i], b = other[i];
        if (!there.has(a)) there.set(a, b); if (!back.has(b)) back.set(b, a);
        same = there.get(a) === b && back.get(b) === a;
      }
      if (same) return name;
    } else {
      let k = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, holes = 0;
      for (let i = 0; i < n; i += step) {
        const a = values[i], b = other[i];
        if (Number.isNaN(a) !== Number.isNaN(b)) { holes++; continue; }
        if (Number.isNaN(a)) continue;
        k++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
      }
      const r = (k * sab - sa * sb) / Math.sqrt((k * saa - sa * sa) * (k * sbb - sb * sb));
      if (k > 50 && Math.abs(r) > 0.997 && holes < k * 0.01) return name;
    }
  }
  return null;
}

/* ---------- Features ---------- */

// A feature is plain data: { name, op, from: [column names], ... }. `valueOf` works it out for one customer.
const level = (spec, get) => spec.from.length > 1 && spec.op === "rate" ? `${get(spec.from[0])} + ${get(spec.from[1])}` : get(spec.from[0]);
export function valueOf(spec, get) {
  const [a, b] = spec.from;
  switch (spec.op) {
    case "is": return get(a);
    case "rate": return spec.map.get(level(spec, get)) ?? spec.base;
    case "age": return spec.ref - get(a);
    case "between": return get(b) - get(a);
    case "ratio": { const d = get(b); return d === 0 ? NaN : get(a) / d; }
    case "times": return get(a) * get(b);
    case "versus": { const m = spec.map.get(get(b)); return m ? get(a) / m : NaN; }
    case "yes": return spec.from.reduce((s, c) => s + YES.test(get(c)), 0);
    case "blanks": return spec.from.reduce((s, c) => { const v = get(c); return s + (v === "" || Number.isNaN(v)); }, 0);
  }
}

/** The plain feature for a column as it comes. */
export const plain = (c, ref) => c.kind === "category" ? { name: human(c.name), op: "rate", from: [c.name] }
  : c.kind === "date" ? { name: `Days since ${human(c.name).toLowerCase()}`, op: "age", from: [c.name], ref } : { name: human(c.name), op: "is", from: [c.name] };

/** New features worth trying, from the strongest columns first. */
export function ideas(columns) {
  const by = kind => columns.filter(c => c.kind === kind).sort((a, b) => b.strength - a.strength), h = c => human(c.name), low = c => h(c).toLowerCase();
  const numbers = by("number").filter(c => c.distinct > 5), categories = by("category").filter(c => c.distinct <= 60), dates = by("date"), out = [];
  const add = (name, formula, op, from, more) => out.push({ name, formula, op, from: from.map(c => c.name), made: true, ...more });
  const flags = categories.filter(c => c.common.some(([v]) => /^(yes|true)$/i.test(v)));
  if (flags.length > 2) add("Services switched on", `How many of ${flags.length} yes/no columns say yes`, "yes", flags);
  const holes = columns.filter(c => c.missing > 0.01);
  if (holes.length > 1) add("Blank fields", `How many of ${holes.length} columns are blank`, "blanks", holes);
  dates.slice(0, 3).forEach((a, i) => dates.slice(i + 1, 3).forEach(b => add(`Days from ${low(a)} to ${low(b)}`, `${h(b)} minus ${low(a)}`, "between", [a, b])));
  const strong = numbers.slice(0, 5);
  // One way round is enough: trees read a ÷ b and b ÷ a the same.
  strong.forEach((b, i) => strong.slice(i + 1).forEach(a => add(`${h(a)} per ${low(b)}`, `${h(a)} ÷ ${low(b)}`, "ratio", [a, b])));
  strong.slice(0, 4).forEach((a, i) => strong.slice(i + 1, 4).forEach(b => add(`${h(a)} × ${low(b)}`, `${h(a)} × ${low(b)}`, "times", [a, b])));
  for (const a of strong.slice(0, 3)) for (const b of categories.slice(0, 2)) add(`${h(a)} vs others with the same ${low(b)}`, `${h(a)} ÷ the average for that ${low(b)}`, "versus", [a, b]);
  categories.slice(0, 4).forEach((a, i) => categories.slice(i + 1, 4).forEach(b => add(`${h(a)} and ${low(b)}`, `${h(a)} combined with ${low(b)}`, "rate", [a, b])));
  return out;
}

const PRIOR = 20;
/**
 * Learns what a feature needs from the training rows and returns its values for every row.
 * Categories become churn rates; a training row's own answer never feeds its own value.
 */
export function fit(spec, table, y, rows) {
  const values = new Float32Array(table.size);
  let at = 0;
  const get = name => table.columns.get(name)[at];
  const ready = { ...spec };
  if (spec.op === "versus") {
    const sums = new Map();
    for (at of rows) { const v = get(spec.from[0]); if (Number.isNaN(v)) continue; const s = sums.get(get(spec.from[1])) ?? [0, 0]; s[0] += v; s[1]++; sums.set(get(spec.from[1]), s); }
    ready.map = new Map([...sums].filter(([, s]) => s[1] >= 10).map(([k, s]) => [k, s[0] / s[1]]));
  }
  if (spec.op !== "rate") { for (at = 0; at < table.size; at++) values[at] = valueOf(ready, get); return { spec: ready, values }; }

  const FOLDS = 5, sums = new Map(), key = i => { at = i; return level(spec, get); };
  let left = 0;
  rows.forEach((i, r) => {
    const k = key(i);
    let s = sums.get(k);
    if (!s) sums.set(k, s = new Float64Array(FOLDS * 2 + 2));
    s[0] += y[i]; s[1]++; s[2 + r % FOLDS * 2] += y[i]; s[3 + r % FOLDS * 2]++;
    left += y[i];
  });
  const base = left / rows.length, rate = (a, b) => (a + PRIOR * base) / (b + PRIOR);
  ready.base = base;
  ready.map = new Map([...sums].map(([k, s]) => [k, rate(s[0], s[1])]));
  for (at = 0; at < table.size; at++) values[at] = ready.map.get(level(spec, get)) ?? base;
  rows.forEach((i, r) => { const s = sums.get(key(i)), f = 2 + r % FOLDS * 2; values[i] = rate(s[0] - s[f], s[1] - s[f + 1]); });
  return { spec: ready, values };
}

/** How well one column alone tells leavers from stayers: 0 is a coin flip, 1 is perfect. */
export function strength(values, y, rows) {
  const isText = typeof values[rows[0]] === "string";
  let groups = values;
  if (!isText) {
    const known = rows.map(i => values[i]).filter(v => !Number.isNaN(v)).sort((a, b) => a - b), cuts = [...new Set(Array.from({ length: 19 }, (_, k) => known[Math.floor((k + 1) * known.length / 20)]))];
    groups = [];
    for (const i of rows) groups[i] = Number.isNaN(values[i]) ? "" : String(cuts.filter(c => c <= values[i]).length);
  }
  const { values: rates } = fit({ op: "rate", from: ["x"] }, { size: groups.length, columns: new Map([["x", groups]]) }, y, rows);
  return Math.max(0, 2 * auc(rates, y, rows) - 1);
}

/** Churn rate across a column's range, for the little charts. */
export function profile(column, values, y, rows) {
  const groups = new Map(), put = (k, i) => { const g = groups.get(k) ?? [0, 0]; g[0] += y[i]; g[1]++; groups.set(k, g); };
  let label = k => k, order = null;
  if (column.kind === "category") { for (const i of rows) put(values[i], i); label = k => k === "" ? "Blank" : k; }
  else {
    const known = rows.map(i => values[i]).filter(v => !Number.isNaN(v)).sort((a, b) => a - b), few = new Set(known).size <= 6;
    const cuts = few ? [...new Set(known)] : [...new Set(Array.from({ length: 6 }, (_, k) => known[Math.floor(k * known.length / 6)]))];
    const show = v => column.kind === "date" ? showDay(v) : (+v.toPrecision(3)).toLocaleString("en-US");
    for (const i of rows) put(Number.isNaN(values[i]) ? -1 : cuts.filter(c => c <= values[i]).length - 1, i);
    label = k => k < 0 ? "Blank" : few ? show(cuts[k]) : k === cuts.length - 1 ? `${show(cuts[k])} or more` : `${show(cuts[k])} to ${show(cuts[k + 1])}`;
    order = (a, b) => a[0] - b[0];
  }
  const list = [...groups].sort(order ?? ((a, b) => b[1][1] - a[1][1])).slice(0, 7);
  return list.map(([k, [left, n]]) => ({ label: label(k), n, rate: left / n }));
}
