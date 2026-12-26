// Turns a log of events (orders, payments, logins) into one row per customer,
// using only what had happened by a chosen day.
import { human, read, showDay } from "./columns.js";

const WINDOWS = [7, 14, 30, 60, 90, 180];

/** Reads the whole log into compact arrays. Past `limit` events it keeps a random half of the customers, and halves again. */
export async function collect(source, { id, date, numbers, categories }, limit) {
  let room = 1 << 16, n = 0, keep = 1, dropped = 0;
  const people = new Map(), names = [];
  let who = new Int32Array(room), when = new Int32Array(room);
  let amounts = numbers.map(() => new Float32Array(room)), kinds = categories.map(() => new Int32Array(room));
  const levels = categories.map(() => ({ index: new Map(), names: [] }));
  const grow = (a, size) => { const b = new a.constructor(size); b.set(a.subarray(0, Math.min(n, size))); return b; };
  const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return ((h ^ h >>> 15) >>> 0) / 4294967296; };
  const pair = numbers.length > 1 ? product(numbers) : null;

  for await (const rows of source.rows()) for (const row of rows) {
    const key = (row[id.at] ?? "").trim(), day = read(date, row[date.at]);
    if (key === "" || Number.isNaN(day)) { dropped++; continue; }
    if (keep < 1 && hash(key) >= keep) continue;
    let p = people.get(key);
    if (p === undefined) { const own = key.split("").join(""); p = names.length; names.push(own); people.set(own, p); }
    if (n === room) {
      if (room >= limit) {
        keep /= 2;
        const stay = names.map(name => hash(name) < keep), to = new Int32Array(names.length);
        let c = 0, m = 0;
        names.forEach((name, i) => { if (stay[i]) { to[i] = c; people.set(name, c); names[c++] = name; } else people.delete(name); });
        names.length = c;
        for (let i = 0; i < n; i++) if (stay[who[i]]) { who[m] = to[who[i]]; when[m] = when[i]; for (const a of [...amounts, ...kinds]) a[m] = a[i]; m++; }
        n = m;
        if (hash(key) >= keep) continue;
        p = people.get(key);
      } else {
        room = Math.min(limit, room * 2);
        who = grow(who, room); when = grow(when, room); amounts = amounts.map(a => grow(a, room)); kinds = kinds.map(a => grow(a, room));
      }
    }
    who[n] = p; when[n] = day;
    numbers.forEach((c, j) => { amounts[j][n] = read(c, row[c.at]); });
    categories.forEach((c, j) => { const v = read(c, row[c.at]), l = levels[j]; let k = l.index.get(v); if (k === undefined) { k = l.names.length; l.names.push(v); l.index.set(v, k); } kinds[j][n] = k; });
    n++;
  }
  // Sort by customer, then by day.
  const start = new Int32Array(names.length + 1), order = new Int32Array(n);
  for (let i = 0; i < n; i++) start[who[i] + 1]++;
  for (let p = 0; p < names.length; p++) start[p + 1] += start[p];
  const at = start.slice();
  for (let i = 0; i < n; i++) order[at[who[i]]++] = i;
  for (let p = 0; p < names.length; p++) order.subarray(start[p], start[p + 1]).sort((a, b) => when[a] - when[b] || a - b);

  const money = numbers.map((c, j) => ({ name: human(c.name), from: [c.name], get: i => amounts[j][i] }));
  if (pair) { const [q, p] = pair.map(c => numbers.indexOf(c)); money.unshift({ name: "Spend", from: pair.map(c => c.name), get: i => amounts[q][i] * amounts[p][i], spend: true }); }
  // A mistyped date far from the rest would stretch the history, so stray days at either end do not count.
  const perDay = new Map();
  for (let i = 0; i < n; i++) perDay.set(when[i], (perDay.get(when[i]) ?? 0) + 1);
  const edge = days => { let skipped = 0, i = 0; for (let k = 0; k < days.length - 1; k++) { skipped += perDay.get(days[k]); if (skipped > n / 1000) break; if (Math.abs(days[k + 1] - days[k]) > 60) i = k + 1; } return days[i]; };
  const days = [...perDay.keys()].sort((a, b) => a - b), first = edge(days), last = edge(days.reverse());
  return { n, names, start, order, when, money, kinds, levels, categories, first, last, keep, dropped };
}

/** Quantity and unit price columns, whose product is what the customer spent. */
function product(numbers) {
  const q = numbers.find(c => /\b(quantity|qty|units)\b/.test(human(c.name).toLowerCase())), p = numbers.find(c => /\b(price|unit price|rate)\b/.test(human(c.name).toLowerCase()));
  return q && p ? [q, p] : null;
}

/** How long a silence means a customer has gone: longer than most gaps, short enough to test on this history. */
export function pickWindow(log) {
  const gaps = [];
  for (let p = 0; p < log.names.length; p++) for (let k = log.start[p] + 1; k < log.start[p + 1]; k++) { const gap = log.when[log.order[k]] - log.when[log.order[k - 1]]; if (gap > 0) gaps.push(gap); }
  gaps.sort((a, b) => a - b);
  const usual = gaps[Math.floor(gaps.length * 0.8)] ?? 30, room = (log.last - log.first) / 5, fits = WINDOWS.filter(w => w <= room);
  return fits.find(w => w >= usual) ?? fits.at(-1) ?? 7;
}

/**
 * One row per customer active in the window before `day`; anyone silent for longer has already left.
 * With `answers`, y is 1 for those silent for the next window. `share` takes a steady random part of the customers.
 */
export function snapshot(log, day, window, answers, share = 1) {
  const { start, order, when, money, kinds, levels, categories } = log, who = [], y = [], out = new Map();
  const put = (name, v) => { let c = out.get(name); if (!c) out.set(name, c = []); c.push(v); };
  const w = `${window} days`;
  for (let p = 0; p < log.names.length; p++) {
    if ((Math.imul(p ^ p >>> 7, 1597334677) >>> 0) / 4294967296 >= share) continue;
    let to = start[p];
    while (to < start[p + 1] && when[order[to]] <= day) to++;
    if (to === start[p] || when[order[to - 1]] <= day - window) continue;
    who.push(p);
    if (answers) y.push(+!(to < start[p + 1] && when[order[to]] <= day + window));
    const lastDay = when[order[to - 1]], firstDay = when[order[start[p]]];
    let days = 1, longest = 0, recent = 0, before = 0;
    for (let k = start[p]; k < to; k++) {
      const d = when[order[k]];
      if (k > start[p]) { const gap = d - when[order[k - 1]]; if (gap > 0) { days++; if (gap > longest) longest = gap; } }
      if (d > day - window) recent++; else if (d > day - 2 * window) before++;
    }
    const usual = days > 1 ? (lastDay - firstDay) / (days - 1) : NaN;
    put("Days since last activity", day - lastDay);
    put("Days since first activity", day - firstDay);
    put("Usual days between visits", usual);
    put("Longest silence so far", days > 1 ? longest : NaN);
    put("Silence compared with usual", usual ? (day - lastDay) / usual : NaN);
    put("Active days per month", days / Math.max(30, day - firstDay + 1) * 30);
    put(`Events in the last ${w}`, recent);
    put(`Change in events from the ${w} before`, recent - before);
    for (const m of money) {
      let sum = 0, late = 0, count = 0;
      for (let k = start[p]; k < to; k++) { const v = m.get(order[k]); if (Number.isNaN(v)) continue; sum += v; count++; if (when[order[k]] > day - window) late += v; }
      put(`${m.name} in the last ${w}`, late);
      put(`Average ${m.name.toLowerCase()} per event`, count ? sum / count : NaN);
    }
    categories.forEach((c, j) => {
      if (levels[j].names.length <= 60) put(`Latest ${human(c.name).toLowerCase()}`, levels[j].names[kinds[j][order[to - 1]]]);
      else { const set = new Set(); for (let k = to - 1; k >= start[p] && when[order[k]] > day - window; k--) set.add(kinds[j][order[k]]); put(`Different ${human(c.name).toLowerCase()} values in the last ${w}`, set.size); }
    });
  }
  return { who, y, columns: out, day: showDay(day) };
}
