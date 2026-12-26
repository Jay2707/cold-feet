import { crowd } from "./crowd.js";
import { explainer, sigmoid } from "./engine/boost.js";
import { human, showDay } from "./engine/columns.js";
import { features, say as inWords } from "./engine/run.js";

const $ = id => document.getElementById(id);
const all = (selector, root = document) => [...root.querySelectorAll(selector)];
// Everything from a file is shown as text, never as markup.
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const count = n => Math.round(n).toLocaleString("en-US");
const pct = (v, digits = 0) => `${(v * 100).toFixed(digits)}%`;
const short = v => { const a = Math.abs(v), sign = v < 0 ? "−" : ""; return sign + (a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 100 ? count(a) : String(+a.toFixed(2))); };
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const PERSON = '<svg viewBox="0 0 24 34" aria-hidden="true"><circle cx="12" cy="7" r="6"/><path d="M2 34c0-13 3-18 10-18s10 5 10 18z"/></svg>';
const SAMPLES = { telecom: { url: "samples/telecom.csv", name: "Telecom customers" }, shop: { url: "samples/shop-orders.csv", name: "Shop orders" } };

let R = null, why = null, current = null; // the latest result, its explainer, and { file, options, sample }

/* ---------- Shared bits ---------- */

function tip(event, title, text) {
  const box = $("tip");
  box.hidden = !title;
  if (!title) return;
  const strong = document.createElement("b");
  strong.textContent = title;
  box.replaceChildren(strong, text ?? "");
  const x = Math.min(event.clientX + 14, innerWidth - box.offsetWidth - 8), y = event.clientY - box.offsetHeight - 12;
  box.style.transform = `translate(${Math.max(8, x)}px, ${y < 8 ? event.clientY + 20 : y}px)`;
}
addEventListener("pointermove", event => {
  const el = event.target.closest?.("[data-tip]");
  if (el) tip(event, ...el.dataset.tip.split("\n")); else if (event.target !== $("crowd")) $("tip").hidden = true;
});

const running = {};
function tween(key, from, to, ms, step) {
  cancelAnimationFrame(running[key]);
  if (calm || from === to) return step(to);
  const begin = performance.now();
  const tick = now => {
    const t = Math.min(1, Math.max(0, now - begin) / ms);
    step(from + (to - from) * (1 - (1 - t) ** 3));
    if (t < 1) running[key] = requestAnimationFrame(tick);
  };
  running[key] = requestAnimationFrame(tick);
}
const shown = {};
const figure = (id, value, format, ms = 400) => tween(id, shown[id] ?? 0, value, ms, v => { shown[id] = v; $(id).textContent = format(v); });

/** Redraw an SVG at its real width whenever that width changes. */
function chart(id, draw) {
  const svg = $(id), render = () => { if (R && svg.clientWidth) svg.innerHTML = draw(svg.clientWidth, svg.clientHeight); };
  new ResizeObserver(render).observe(svg);
  return render;
}
const table = (id, head, rows) => { $(id).innerHTML = `<thead><tr>${head.map(h => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody>`; };
const listen = (ids, type, run) => ids.forEach(id => $(id).addEventListener(type, run));

async function copy(text, done, fallback) {
  try { await navigator.clipboard.writeText(text); done(); } catch { fallback?.(); }
}

// Inside claude.ai a page may only save files through this; elsewhere an ordinary link works.
const saver = window.claude?.use?.("downloads").catch(() => null);
async function save(name, blob) {
  const downloads = saver && await Promise.race([saver, new Promise(r => setTimeout(r, 4000, null))]);
  if (downloads) return downloads.save({ filename: name, data: blob });
  if (window.claude) throw new Error("Downloads are not available in this view.");
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

addEventListener("click", event => {
  const link = event.target.closest('a[href^="#"]');
  if (!link) return;
  event.preventDefault();
  const target = $(link.hash.slice(1));
  target.scrollIntoView({ behavior: calm ? "instant" : "smooth" });
  if (target.matches("section")) { target.tabIndex = -1; target.focus({ preventScroll: true }); }
});

const arrive = new IntersectionObserver(entries => entries.forEach(({ isIntersecting, target }) => {
  if (!isIntersecting) return;
  arrive.unobserve(target);
  target.classList.add("draw");
  setTimeout(() => target.classList.remove("draw"), 1800);
}), { threshold: 0.3 });
const here = new IntersectionObserver(entries => entries.forEach(({ isIntersecting, target }) => {
  const link = document.querySelector(`nav span a[href="#${target.id}"]`);
  if (isIntersecting) link?.setAttribute("aria-current", "true"); else link?.removeAttribute("aria-current");
}), { rootMargin: "-50% 0px -49% 0px" });
all("section").forEach(s => here.observe(s));

/* ---------- The crowd ---------- */

const runs = {};
let hall = null;
try {
  hall = crowd({
    canvas: $("crowd"), calm, labels: { front: $("label-front"), back: $("label-back") },
    onHover: (event, p) => tip(event, p?.name && `${pct(p.risk / 1e4)} risk`, p && `${p.name}${+$("stage").dataset.view >= 2 ? p.left ? ", left" : ", stayed" : ""}`),
    onDone: ({ by, kept, leavers, total }) => { runs[by] = kept; focusOn($("c-result")); campaignSays(`In this run, churn falls from ${pct(leavers / total, 1)} to ${pct((leavers - kept) / total, 1)}.${runs.ranked !== undefined && runs.random !== undefined ? "" : ` Now try it ${by === "ranked" ? "at random" : "with the riskiest"}.`}`); },
  });
  hall.load(Array.from({ length: 1400 }, () => [0, 0, ""]), true);
} catch (error) {
  console.warn("3D view unavailable:", error);
  document.body.classList.add("flat");
}

function look(view) {
  $(`v-${view}`).checked = true;
  $("stage").dataset.view = view;
  $("top").dataset.view = view;
  $("campaign").hidden = view !== 3;
  hall?.view(view);
  if (view === 3) campaign();
}
let sorting = 0;
$("views").addEventListener("change", event => { clearTimeout(sorting); look(+event.target.value); });

const picking = () => $("c-model").checked ? "ranked" : "random";
function campaign() {
  if (!hall || !R) return;
  const share = $("c-contact").value / 100;
  hall.choose(share, picking());
  $("c-contact-out").textContent = `${$("c-contact").value}%`;
  $("c-save-out").textContent = `${$("c-save").value}%`;
  campaignSays(`Reaches ${hall.reached(share, picking())} of the ${hall.leavers} who left. In the simulation each one stays with the chance you set.`);
}
function campaignSays(text) {
  const bar = (key, name) => runs[key] === undefined ? "" : `<div class="${key}"><span>${name}</span><i style="--w:${runs[key] / hall.leavers * 100}%"></i><b>${runs[key]} kept</b></div>`;
  $("c-result").innerHTML = `${bar("ranked", "Riskiest")}${bar("random", "Random")}<p>${text}</p>`;
}
listen(["c-contact", "c-save"], "input", () => { delete runs.ranked; delete runs.random; campaign(); });
listen(["c-model", "c-random"], "change", campaign);
$("campaign").addEventListener("submit", event => { event.preventDefault(); campaign(); focusOn($("stage")); hall.start($("c-save").value / 100); });
// On a small screen the controls sit below the crowd, so move to whichever matters now.
function focusOn(el) { if (innerWidth <= 900) el.scrollIntoView({ block: "center", behavior: calm ? "instant" : "smooth" }); }

/* ---------- Running the engine ---------- */

const STEPS = ["read", "columns", "clean", "ideas", "train", "test", "score"];
const SAYS = {
  read: d => d.rows ? `Read ${plural(d.rows, "row")}` : "Reading the file",
  columns: d => d.window ? `Found ${plural(d.customers, "customer")}. ${d.window} days of silence counts as leaving` : `Worked out ${plural(d.columns, "column")}`,
  clean: d => `Dropped ${plural(d.removed, "column")}, kept ${d.kept}`,
  ideas: d => d.kept === undefined ? "Trying new columns" : `Tried ${plural(d.trying, "new column")}, kept ${d.kept}`,
  train: d => `Training, ${plural(d.trees, "tree")} so far`,
  test: d => `Testing on ${plural(d.customers, "customer")} it has not seen`,
  score: () => "Scoring every customer",
};
let worker = null, busy = false;

function engine(message) {
  if (busy) { worker?.terminate(); worker = null; }
  busy = true;
  if (worker === false) return import("./worker.js").then(m => m.job(message, hear));
  if (!worker) {
    try { worker = new Worker(new URL("worker.js", import.meta.url), { type: "module" }); }
    catch { worker = false; return engine(message); }
    let alive = false;
    worker.onmessage = event => { alive = true; hear(event.data); };
    // Some embedded views refuse workers. The page then does the work itself, less smoothly.
    worker.onerror = event => { if (!alive) { worker = false; engine(message); } else hear({ error: event.message || "The engine stopped. The file may be too large for this browser." }); };
  }
  worker.postMessage(message);
}

function start(file, options = {}, sample = null) {
  current = { file, options, sample };
  document.body.classList.add("busy");
  $("outcome").hidden = true;
  $("status").classList.remove("bad");
  $("steps").innerHTML = STEPS.map(s => `<li id="step-${s}"></li>`).join("");
  $("now").textContent = `Opening ${sample ?? file.name}`;
  $("bar").style.width = "2%";
  if (hall) look(0);
  engine({ file, options });
}

function hear({ stage, detail, result, scored, error, facts, wasScoring }) {
  if (stage) {
    if (!document.body.classList.contains("busy")) { $("p-say").textContent = SAYS[stage](detail); return; }
    const at = STEPS.indexOf(stage);
    $("now").textContent = SAYS[stage](detail);
    $("bar").style.width = `${(at + (detail.share ?? 0.5)) / STEPS.length * 100}%`;
    STEPS.forEach((s, i) => { $(`step-${s}`).className = i < at ? "done" : i === at ? "on" : ""; });
    return;
  }
  busy = false;
  document.body.classList.remove("busy");
  if (scored) return rescored(scored);
  if (error) {
    if (wasScoring) { $("p-say").textContent = error; return; }
    $("status").classList.add("bad");
    $("now").textContent = error;
    $("bar").style.width = "0";
    if (facts) { setup(facts, { rowIs: facts.rowIs }); $("outcome").replaceChildren($("setup")); $("outcome").hidden = false; }
    return;
  }
  show(result);
}

function show(result) {
  R = result;
  why = explainer(R.model);
  delete runs.ranked; delete runs.random;
  if ($("setup").parentElement !== $("columns")) $("columns").insertBefore($("setup"), document.querySelector(".peek"));
  $("main").hidden = false;
  STEPS.forEach(s => { $(`step-${s}`).className = "done"; });
  $("bar").style.width = "100%";
  const tenth = R.test.gains[9], reach = tenth.caught / R.test.leavers;
  $("now").textContent = `${current.sample ? `Sample: ${current.sample}. ` : ""}${plural(R.file.rows, "row")}, done in ${R.seconds.toFixed(1)} seconds`;
  $("outcome").innerHTML = `<strong>${pct(reach)}</strong><p>of the people who left were in the riskiest tenth. Random contact would reach 10%.</p><p class="actions"><a class="button" href="#customers">See who is at risk</a></p>`;
  $("outcome").hidden = false;
  if (hall) {
    hall.load(R.crowd, false);
    look(0);
    clearTimeout(sorting);
    sorting = setTimeout(look, calm ? 0 : 900, 1);
  }
  columns(); results(); drivers(); customers(); plan(true); game();
  all("figure").forEach(f => { arrive.unobserve(f); arrive.observe(f); });
}

async function sample(key) {
  const { url, name } = SAMPLES[key];
  try {
    $("now").textContent = `Loading ${name.toLowerCase()}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error();
    start(new File([await response.blob()], url.split("/").pop()), {}, name);
  } catch { $("now").textContent = "The sample could not be loaded. Add your own file instead."; }
}

$("file").addEventListener("change", event => { const file = event.target.files[0]; event.target.value = ""; if (file) take(file); });
function take(file) { $("top").scrollIntoView({ behavior: calm ? "instant" : "smooth" }); start(file); }
all("[data-sample]").forEach(b => b.addEventListener("click", () => sample(b.dataset.sample)));
let over = 0;
addEventListener("dragenter", event => { if (event.dataTransfer?.types.includes("Files")) { over++; document.body.classList.add("over"); } });
addEventListener("dragleave", () => { if (over && !--over) document.body.classList.remove("over"); });
addEventListener("dragover", event => event.preventDefault());
addEventListener("drop", event => { event.preventDefault(); over = 0; document.body.classList.remove("over"); const file = event.dataTransfer?.files[0]; if (file) take(file); });

/* ---------- Columns ---------- */

let pending = {}, showing = 24;
/** Small bars of the share who left in each group. */
const spark = profile => { const top = Math.max(...profile.map(p => p.rate), 0.01); return `<div class="spark">${profile.map(p => `<i data-tip="${esc(p.label)}\n${pct(p.rate)} left, of ${esc(count(p.n))}"><i style="height:${Math.max(4, p.rate / top * 100)}%"></i></i>`).join("")}</div>`; };

function setup(facts, s) {
  const options = (list, chosen, none) => (none ? `<option value="">${none}</option>` : "") + list.map(v => `<option${v === chosen ? " selected" : ""}>${esc(v)}</option>`).join("");
  const field = (id, label, inner) => `<label for="${id}">${label}<select id="${id}">${inner}</select></label>`, { targets, names, dates, numbers } = facts.choices;
  const target = targets.find(t => t.name === s.target);
  $("setup").innerHTML = `<fieldset class="pick"><legend>Each row is</legend><label><input type="radio" name="rowIs" id="t-customer" value="customer"${s.rowIs === "customer" ? " checked" : ""}><span>A customer</span></label><label><input type="radio" name="rowIs" id="t-event" value="event"${s.rowIs === "event" ? " checked" : ""}><span>An event</span></label></fieldset>`
    + (s.rowIs === "customer" ? field("t-target", "Column that says who left", options(targets.map(t => t.name), s.target, s.target ? "" : "Choose a column")) + (target ? field("t-leaving", "Value that means left", options(target.values, s.leaving ?? target.leaving)) : "") + field("t-id", "Customer ID", options(names, s.id, "None")) + field("t-money", "What they pay", options(numbers, s.money, "Not in the file"))
      : field("t-id", "Customer ID", options(names, s.id, s.id ? "" : "Choose a column")) + field("t-date", "Date", options(dates, s.date, s.date ? "" : "Choose a column")) + field("t-window", "Silence that counts as leaving", [7, 14, 30, 60, 90, 180].map(d => `<option value="${d}"${d === s.window ? " selected" : ""}>${d} days</option>`).join("")))
    + (R && facts === R ? "" : '<button class="button">Learn from this</button>');
  $("setup").dataset.facts = "";
  setup.now = { facts, s };
}
$("setup").addEventListener("change", event => {
  const { facts, s } = setup.now, key = { rowIs: "rowIs", "t-target": "target", "t-leaving": "leaving", "t-id": "id", "t-date": "date", "t-money": "money", "t-window": "window" }[event.target.name || event.target.id], value = key === "window" ? +event.target.value : event.target.value;
  const next = { ...s, [key]: value };
  if (key === "target") next.leaving = facts.choices.targets.find(t => t.name === value)?.leaving;
  pending = { ...pending, [key]: value || null };
  if (key === "target") pending.leaving = next.leaving;
  if (key === "rowIs") { delete pending.target; delete pending.leaving; next.target = null; if (value === "event") next.window ??= undefined; }
  setup(facts, next);
  changed();
});
$("setup").addEventListener("submit", event => { event.preventDefault(); retrain(); });

function changed() {
  const n = Object.keys(pending).length;
  $("again").hidden = !n || !R || $("setup").parentElement !== $("columns");
  $("again-say").textContent = "Your changes are ready.";
}
function retrain() {
  const { file, options, sample: name } = current, merged = { ...options };
  for (const [key, value] of Object.entries(pending)) {
    if (key.startsWith("column:")) continue;
    if (key === "rowIs" && value !== (R?.settings.rowIs ?? options.rowIs)) for (const k of ["target", "leaving", "id", "date", "money", "window"]) delete merged[k];
    if (value === null) delete merged[key]; else merged[key] = value;
    if (value === null && ["id", "money"].includes(key)) merged[key] = null;
  }
  const use = new Set(merged.use), skip = new Set(merged.skip);
  for (const [key, on] of Object.entries(pending)) if (key.startsWith("column:")) { const c = key.slice(7); (on ? use : skip).add(c); (on ? skip : use).delete(c); }
  merged.use = [...use]; merged.skip = [...skip];
  pending = {}; changed();
  $("top").scrollIntoView({ behavior: calm ? "instant" : "smooth" });
  start(file, merged, name);
}
$("again-go").addEventListener("click", retrain);
$("again-undo").addEventListener("click", () => { pending = {}; columns(); });

/** Every column and what became of it, in one list. */
function cardList() {
  const event = R.settings.rowIs === "event", share = Object.fromEntries(R.drivers.map(d => [d.name, d]));
  const raw = R.columns.map(c => ({ ...c, type: c.status === "removed" ? "removed" : "used", switch: c.status === "kept" || c.status === "removed" }));
  const built = [...R.derived.map(c => ({ ...c, type: c.status === "removed" ? "removed" : "built", reason: c.reason ?? "Worked out from the log for each customer", switch: true })), ...R.made.map(m => ({ name: m.name, kind: "built", type: "built", reason: m.formula, profile: share[m.name].profile, made: true }))];
  return event ? [...built, ...raw.map(c => ({ ...c, switch: false }))] : [...raw.filter(c => c.type === "used").sort((a, b) => (b.strength ?? 9) - (a.strength ?? 9)), ...built, ...raw.filter(c => c.type === "removed")];
}

function columns() {
  pending = {};
  setup(R, R.settings);
  changed();
  const list = cardList(), n = type => list.filter(c => c.type === type).length, event = R.settings.rowIs === "event", [, everything, final] = R.compare;
  $("k-title").textContent = event ? `${plural(R.file.columns, "column")} became ${n("built")} measures of each customer` : `${plural(R.file.columns, "column")} in, ${n("removed")} thrown out${n("built") ? `, ${n("built")} built` : ""}`;
  const gap = final.auc - everything.auc, fewer = everything.columns - final.columns;
  $("k-lead").textContent = event ? `The log has no column for leaving, so ${R.settings.window} days of silence counts as gone. Each customer's history is summed up using only what had happened by that day.`
    : `${gap > 0.0015 ? "The cleaned set is more accurate than using everything." : gap > -0.004 ? "The cleaned set is as accurate as using everything" + (fewer > 0 ? `, with ${plural(fewer, "column")} fewer.` : ".") : "Using everything was slightly more accurate this time, so you may want to switch some back on."} ${R.tried ? `${plural(R.tried, "new column")} ${R.tried === 1 ? "was" : "were"} tried and ${R.made.length || "none"} earned a place. ` : ""}Overrule anything below.`;
  table("preview", R.choices.names, R.preview);
  showing = 24;
  const kinds = [["all", "All", list.length], ["used", "Used", n("used")], ["built", "Built", n("built")], ["removed", "Removed", n("removed")]];
  $("k-show").innerHTML = "<legend>Show</legend>" + kinds.map(([v, label, k], i) => `<label><input type="radio" name="k-show" id="k-${v}" value="${v}"${i ? "" : " checked"}><span>${label} ${k}</span></label>`).join("");
  $("k-find").value = "";
  cards();
}
const KIND = { number: "Number", category: "Category", date: "Date", built: "New" };
function cards() {
  const type = document.querySelector("[name=k-show]:checked").value, find = $("k-find").value.trim().toLowerCase();
  const list = cardList().filter(c => (type === "all" || c.type === type) && c.name.toLowerCase().includes(find));
  $("k-cards").innerHTML = list.slice(0, showing).map((c, i) => {
    const on = pending[`column:${c.name}`] ?? c.type !== "removed", facts = [KIND[c.kind], c.distinct > 1 && !c.derived ? `${count(c.distinct)} different` : "", c.missing > 0.005 ? `${pct(c.missing)} blank` : ""].filter(Boolean).join(", ");
    return `<article class="${c.type}${c.status === "target" ? " target" : ""}" style="--i:${Math.min(i, 24)}"><header><h3>${esc(c.made || c.derived ? c.name : c.name)}</h3><small>${facts}</small></header>
      ${c.profile?.length > 1 ? spark(c.profile) : `<p class="examples">${(c.examples ?? []).map(e => `<span>${esc(e.slice(0, 40))}</span>`).join("")}</p>`}
      <p>${esc(c.warn ?? c.reason ?? (c.strength > 0.35 ? "Strong on its own" : c.strength > 0.12 ? "Useful on its own" : "Helps in combination"))}</p>
      ${c.switch ? `<label class="switch"><input type="checkbox" data-name="${esc(c.name)}"${on ? " checked" : ""}>Use it</label>` : ""}</article>`;
  }).join("") || "<p>No column matches.</p>";
  $("k-more").hidden = list.length <= showing;
  $("k-more").textContent = `Show ${list.length - showing} more`;
}
$("k-more").addEventListener("click", () => { showing = Infinity; cards(); });
$("k-show").addEventListener("change", cards);
$("k-find").addEventListener("input", cards);
$("k-cards").addEventListener("change", event => {
  const key = `column:${event.target.dataset.name}`;
  if (key in pending) delete pending[key]; else pending[key] = event.target.checked;
  changed();
});

/* ---------- Accuracy ---------- */

const at = share => R.test.gains[Math.max(0, share - 1)];
function results() {
  const { test, compare } = R, tenth = at(10), lift = tenth.caught / test.leavers / (tenth.contacted / test.customers);
  $("r-title").textContent = `Contact one in ten, reach ${pct(tenth.caught / test.leavers)} of the leavers`;
  $("r-lead").textContent = `Checked on ${plural(test.customers, "customer")} the model had never seen, of whom ${count(test.leavers)} left${test.day ? `, starting on ${test.day}, after everything it learned from` : ""}. That is ${lift.toFixed(1)} times what contacting people at random would reach.`;
  $("compare").innerHTML = compare.map((c, i) => `<div${i === 2 ? ' class="model"' : ""}><span>${esc(c.name)}<b>${pct(c.auc, 1)}</b></span><i style="width:${Math.max(1, (c.auc - 0.5) * 200)}%"></i></div>`).join("") + '<p class="axis"><span>50% guessing</span><span>100% perfect</span></p>';
  $("r-margin").textContent = `Give or take ${(test.error * 100).toFixed(1)} points, because the test group is limited. Statisticians call this number AUC.`;
  const top = Math.max(...test.calibration.flatMap(c => [c.predicted, c.actual]));
  $("calibration").innerHTML = test.calibration.map((c, i) => `<i data-tip="Group ${i + 1} of 10\nSaid ${pct(c.predicted, 1)}, happened ${pct(c.actual, 1)}"><i class="m" style="height:${c.predicted / top * 100}%"></i><i class="a" style="height:${c.actual / top * 100}%"></i></i>`).join("");
  table("gains-table", ["Contacted", "People", "Leavers reached", "Share of leavers"], [5, 10, 20, 30, 50].map(k => [`${k}%`, count(at(k).contacted), count(at(k).caught), pct(at(k).caught / test.leavers)]));
  reading();
}
const drawGains = chart("gains-chart", (w, h) => {
  const left = 44, bottom = 34, top = 12, right = 10, x = s => left + (w - left - right) * s, y = v => top + (h - top - bottom) * (1 - v), k = +$("r-share").value;
  const line = [[0, 0], ...R.test.gains.map((g, i) => [(i + 1) / 100, g.caught / R.test.leavers])].map(([a, b], i) => `${i ? "L" : "M"}${x(a).toFixed(1)},${y(b).toFixed(1)}`).join("");
  return [0, 0.25, 0.5, 0.75, 1].map(v => `<line x1="${left}" x2="${w - right}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="0" y="${y(v) + 5}">${pct(v)}</text>`).join("")
    + `<path d="${line}L${x(1)},${y(0)}Z" fill="var(--warm)"/><path d="M${x(0)},${y(0)}L${x(1)},${y(1)}" stroke="#fff" stroke-width="2" stroke-dasharray="6 5"/><path class="line" pathLength="1" d="${line}" fill="none" stroke="#fff" stroke-width="3.500"/>`
    + `<line x1="${x(k / 100)}" x2="${x(k / 100)}" y1="${top}" y2="${y(0)}" stroke="#fff" stroke-width="1.500"/><circle cx="${x(k / 100)}" cy="${y(at(k).caught / R.test.leavers)}" r="8" fill="var(--sun)" stroke="var(--ink)" stroke-width="2.500"/>`
    + [0, 0.25, 0.5, 0.75, 1].map(v => `<text x="${x(v)}" y="${h - 8}" text-anchor="${v === 0 ? "start" : v === 1 ? "end" : "middle"}">${pct(v)}</text>`).join("")
    + Array.from({ length: 50 }, (_, i) => `<rect x="${x(i / 50)}" y="0" width="${(w - left - right) / 50}" height="${h}" fill="transparent" data-tip="Contact ${i * 2 + 2}%\nReach ${pct(at(i * 2 + 2).caught / R.test.leavers)} of the leavers"/>`).join("");
});
function reading() {
  const k = +$("r-share").value, g = at(k);
  $("r-share-out").textContent = `${k}%`;
  $("r-reading").textContent = `You reach ${pct(g.caught / R.test.leavers)} of the leavers. Of every 100 people you contact, ${Math.round(g.caught / g.contacted * 100)} were about to leave.`;
  drawGains();
}
$("r-share").addEventListener("input", reading);

/* ---------- Reasons ---------- */

function drivers() {
  const list = R.drivers.filter(d => d.profile.length > 1).slice(0, 6), base = R.test.leavers / R.test.customers;
  $("d-title").textContent = `${list[0].name} says the most`;
  $("d-cards").innerHTML = list.map(d => {
    const top = Math.max(...d.profile.map(p => p.rate), 0.01), worst = d.profile.filter(p => p.n >= 20).sort((a, b) => b.rate - a.rate)[0] ?? d.profile[0];
    return `<figure><figcaption><b>${esc(d.name)}</b>${pct(d.share)} of the model's thinking${d.made ? ". Built by Cold Feet" : ""}</figcaption><div class="rows">${d.profile.map(p => `<div${p === worst ? ' class="worst"' : ""} data-tip="${esc(p.label)}\n${pct(p.rate, 1)} left, of ${count(p.n)}"><span>${esc(p.label)}</span><i><i style="width:${Math.max(1, p.rate / top * 100)}%"></i></i><b>${pct(p.rate)}</b></div>`).join("")}</div><p class="small">${worst.rate > base ? `${(worst.rate / base).toFixed(1)} times the average in the darkest group` : ""}</p></figure>`;
  }).join("");
}

/* ---------- Customers ---------- */

let view = [], chosen = null, values = null, scoredBlob = null, scoredName = "";
const PERSONAL = /\b(gender|sex|age|senior|married|marital|partner|dependents?|country|geography|region|city|state|race|ethnicity|religion|nationality|language|surname|name)\b/i;
const column = name => R.model.columns.find(c => c.name === name);
const word = (name, v) => v === "" || Number.isNaN(v) ? "Blank" : column(name)?.kind === "date" ? showDay(v) : typeof v === "number" ? (+v.toPrecision(6)).toLocaleString("en-US") : v;
const stake = p => { const v = p.values[R.model.money]; return v > 0 ? v : 0; };
const judge = row => { const get = name => row[name], x = features(R.model, get), phi = why(x); return { risk: sigmoid(phi.reduce((a, b) => a + b, 0)), phi, x, get }; };
const average = () => R.test.leavers / R.test.customers;

function customers() {
  scoredBlob = R.csv;
  scoredName = `${R.file.name.replace(/\.(csv|tsv|txt|json|jsonl|ndjson|xlsx)?(\.gz)?$/i, "")}-scored.csv`;
  const { counts } = R;
  $("p-title").textContent = `${plural(counts.high, "customer")} to talk to first`;
  $("p-lead").textContent = `${plural(counts.here, "customer")} ${counts.day ? `active before ${counts.day}` : "in the file have not left"}. These are as risky as the top tenth in the test. The download has your own file back, with a risk, a group and three reasons added.`;
  $("p-say").textContent = "";
  $("p-text").hidden = true;
  $("p-sort").disabled = !column(R.model.money);
  $("p-sort").value = "risk";
  $("p-find").value = "";
  people();
}
function people() {
  const find = $("p-find").value.trim().toLowerCase(), byMoney = $("p-sort").value === "money";
  view = R.customers.filter(p => String(p.id).toLowerCase().includes(find));
  if (byMoney) view.sort((a, b) => b.risk * stake(b) - a.risk * stake(a));
  const lead = R.show.filter(n => column(n)).slice(0, 2);
  $("queue").innerHTML = view.map((p, i) => `<div role="option" id="p${i}" aria-selected="false" data-i="${i}"><span>${esc(p.id)}<small>${lead.map(n => `${esc(human(n))}: ${esc(word(n, p.values[n]))}`).join(", ")}</small></span><i><i style="width:${p.risk * 100}%"></i></i><b>${pct(p.risk)}</b></div>`).join("") || `<p>No one matches. The list holds the riskiest ${R.customers.length}; the download has everyone.</p>`;
  $("queue").scrollTop = 0;
  if (view.length) choose(0);
}
function choose(i, scroll) {
  $("queue").querySelector("[aria-selected=true]")?.setAttribute("aria-selected", "false");
  chosen = i;
  values = { ...view[i].values };
  $(`p${i}`).setAttribute("aria-selected", "true");
  $("queue").setAttribute("aria-activedescendant", `p${i}`);
  if (scroll) $(`p${i}`).scrollIntoView({ block: "nearest" });
  $("w-found").textContent = "";
  inputs();
  detail();
}
$("queue").addEventListener("click", event => { const row = event.target.closest("[role=option]"); if (row) choose(+row.dataset.i); });
$("queue").addEventListener("keydown", event => {
  const to = { ArrowDown: chosen + 1, ArrowUp: chosen - 1, Home: 0, End: view.length - 1 }[event.key];
  if (to === undefined || !view.length) return;
  event.preventDefault();
  choose(Math.min(view.length - 1, Math.max(0, to)), true);
});
$("p-find").addEventListener("input", people);
$("p-sort").addEventListener("change", people);

function detail() {
  const { risk, phi, x, get } = judge(values), before = view[chosen].risk, edited = Math.abs(risk - before) > 0.0005;
  $("who").textContent = `${view[chosen].id}, risk of leaving`;
  figure("risk", risk, v => pct(v), 700);
  $("versus").textContent = edited ? `Was ${pct(before)} before your changes` : `${(risk / average()).toFixed(1)} times the average customer`;
  const group = 1 + R.model.cuts.filter(c => risk < c).length;
  $("group").textContent = group === 1 ? "As risky as the top tenth in the test." : `In risk group ${group} of 10.`;
  const walker = $("walker"), to = `${Math.min(100, risk * 100)}%`;
  if (walker.style.getPropertyValue("--at") !== to) { walker.style.setProperty("--at", to); walker.classList.remove("walk"); void walker.offsetWidth; walker.classList.add("walk"); }
  const order = R.model.specs.map((s, f) => f).sort((a, b) => Math.abs(phi[b]) - Math.abs(phi[a])), top = order.slice(0, 6), rest = order.slice(6), widest = Math.abs(phi[top[0]]) || 1;
  const row = (text, v) => `<div class="${v > 0 ? "up" : "down"}"><span>${esc(text)}</span><i style="--w:${Math.max(1, Math.min(1, Math.abs(v) / widest) * 50)}%"></i><b>×${Math.exp(v).toFixed(1)}</b></div>`;
  $("reasons").innerHTML = '<div class="head"><span></span><span><span>Lowers risk</span><span>Raises risk</span></span><span>Odds</span></div>' + top.map(f => row(inWords(R.model.specs[f], get, x[f]), phi[f])).join("") + (rest.length ? row(plural(rest.length, "smaller reason"), rest.reduce((s, f) => s + phi[f], 0)) : "");
}

function inputs() {
  const names = R.show.filter(n => column(n)).slice(0, 6);
  $("whatif").innerHTML = names.map((n, i) => {
    const c = column(n), v = values[n], id = `w-${i}`;
    if (c.kind === "category") { const list = [...new Set([v, ...(c.options ?? []).slice(0, 40)])]; return `<label for="${id}">${esc(human(n))}<select id="${id}" data-name="${esc(n)}">${list.map(o => `<option value="${esc(o)}"${o === v ? " selected" : ""}>${esc(o || "Blank")}</option>`).join("")}</select></label>`; }
    return c.kind === "date" ? `<label for="${id}">${esc(human(n))}<input type="date" id="${id}" data-name="${esc(n)}" value="${Number.isNaN(v) ? "" : showDay(v)}"></label>` : `<label for="${id}">${esc(human(n))}<input type="number" step="any" id="${id}" data-name="${esc(n)}" value="${Number.isNaN(v) ? "" : +v.toFixed(2)}"></label>`;
  }).join("");
}
$("whatif").addEventListener("submit", event => event.preventDefault());
$("whatif").addEventListener("input", event => {
  const { name } = event.target.dataset, kind = column(name).kind, text = event.target.value;
  values[name] = kind === "category" ? text : text === "" ? NaN : kind === "date" ? Math.floor(Date.parse(text) / 864e5) : +text;
  $("w-found").textContent = "";
  detail();
});
$("w-reset").addEventListener("click", () => choose(chosen));

/** Try every common option of every category a company could change, one at a time. */
$("w-best").addEventListener("click", () => {
  const start = view[chosen], tries = [];
  for (const c of R.model.columns) {
    if (c.kind !== "category" || !c.options || c.distinct > 30 || PERSONAL.test(human(c.name)) || c.name.startsWith("Latest ")) continue;
    for (const o of c.options.slice(0, 12)) if (o !== start.values[c.name]) { const row = { ...start.values, [c.name]: o }; tries.push({ c, o, row, risk: judge(row).risk }); }
  }
  const best = tries.sort((a, b) => a.risk - b.risk)[0];
  if (!best || best.risk > start.risk - 0.01) { choose(chosen); $("w-found").textContent = tries.length ? "No single change lowers this risk by much." : "This file has no columns you could change for a customer, such as a plan or contract."; return; }
  values = best.row;
  inputs(); detail();
  $("w-found").textContent = `Lowest risk: ${human(best.c.name).toLowerCase()} set to ${best.o}. ${pct(start.risk)} becomes ${pct(best.risk)}.`;
});

$("p-save").addEventListener("click", async () => {
  $("p-say").textContent = "Preparing the file";
  try { await save(scoredName, scoredBlob); $("p-say").textContent = `${scoredName}, ${plural(R.counts.scored, "customer")}`; }
  catch (error) { $("p-say").textContent = `The file was not saved. ${error.message ?? ""} You can still copy the list.`; }
});
$("p-copy").addEventListener("click", () => {
  const cell = v => /[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : v, names = R.show.filter(n => column(n));
  const csv = [["customer", "churn_risk", "risk_group", ...names].map(cell).join(), ...view.map(p => [p.id, p.risk.toFixed(4), p.group, ...names.map(n => word(n, p.values[n]))].map(v => cell(String(v))).join())].join("\n");
  copy(csv, () => { $("p-say").textContent = `Copied ${plural(view.length, "customer")}`; }, () => { Object.assign($("p-text"), { hidden: false, value: csv }); $("p-text").select(); $("p-say").textContent = "Press Ctrl+C or Cmd+C to copy"; });
});
$("fresh").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || busy) return;
  $("p-say").textContent = `Opening ${file.name}`;
  engine({ score: file });
});
function rescored({ counts, customers: list, csv, name }) {
  R = { ...R, counts, customers: list, csv, file: { ...R.file, name } };
  customers();
  $("p-lead").textContent = `${plural(counts.here, "customer")} from ${name}, scored with the model learned above.`;
  $("p-say").textContent = `Scored ${plural(counts.scored, "customer")}`;
}

/* ---------- Campaign plan ---------- */

let series = null, found = false;
const number = id => Math.max(0, +$(id).value || 0);
function plan(fresh) {
  const { test } = R, everyone = test.gains.at(-1), typical = everyone.worth / test.leavers;
  if (fresh) {
    const worth = typical > 0 ? typical : 50;
    $("b-worth-name").textContent = test.money ? `${human(test.money)}, average leaver` : "What one payment is worth";
    $("b-worth").value = +worth.toPrecision(3);
    $("b-cost").value = +(worth * 0.2).toPrecision(1);
    $("b-people").value = Math.max(100, R.counts.here);
  }
  const people = number("b-people"), keep = number("b-save") / 100, scale = people / test.customers, worth = number("b-worth") * number("b-months"), cost = number("b-cost"), k = number("b-contact");
  // Riskier customers can be worth more or less than average, so the file's own amounts set the shape.
  const value = g => typical > 0 ? g.worth / typical : g.caught;
  const net = (g, share, random) => ((random ? value(everyone) * share : value(g)) * worth * keep - (random ? test.customers * share : g.contacted) * cost) * scale;
  series = { model: test.gains.slice(0, 50).map((g, i) => net(g, (i + 1) / 100)), random: test.gains.slice(0, 50).map((g, i) => net(g, (i + 1) / 100, true)) };
  const g = at(k), even = g.contacted * cost / (value(g) * worth);
  $("b-contact-out").textContent = `${k}%`; $("b-save-out").textContent = pct(keep); $("b-months-out").textContent = number("b-months");
  figure("f-kept", g.caught * keep * scale, count);
  figure("f-net", series.model[k - 1], short);
  $("f-net-note").textContent = `net value, from contacting ${count(g.contacted * scale)} people. At random: ${short(series.random[k - 1])}`;
  $("f-even").textContent = even <= 1 ? pct(even, 1) : "Never";
  $("f-even-note").textContent = even <= 1 ? "of the leavers reached must stay for it to pay for itself" : "At this cost it cannot pay for itself";
  const p = g.caught / g.contacted, q = p * (1 - keep);
  $("f-test").textContent = p > q ? count(Math.ceil(7.85 * (p * (1 - p) + q * (1 - q)) / (p - q) ** 2)) : "None"; // 80% power, 5% two-sided
  if (!found) $("b-note").textContent = "";
  found = false;
  drawNet();
}
const drawNet = chart("net-chart", (w, h) => {
  const left = 66, bottom = 34, top = 14, right = 12, k = number("b-contact"), values = [...series.model, ...series.random, 0], high = Math.max(...values), low = Math.min(...values), raw = (high - low) / 4 || 1, power = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(m => m * power).find(s => s >= raw), min = Math.floor(low / step) * step, max = Math.ceil(high / step) * step || step;
  const x = i => left + (w - left - right) * i / 50, y = v => top + (h - top - bottom) * (max - v) / (max - min), path = s => `M${x(0)},${y(0)}` + s.map((v, i) => `L${x(i + 1).toFixed(1)},${y(v).toFixed(1)}`).join("");
  return Array.from({ length: Math.round((max - min) / step) + 1 }, (_, i) => min + i * step).map(v => `<line x1="${left}" x2="${w - right}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"${Math.abs(v) < step / 1e6 ? ' stroke-width="2.500"' : ""}/><text x="0" y="${y(v) + 5}">${short(v)}</text>`).join("")
    + [10, 20, 30, 40, 50].map(v => `<text x="${x(v)}" y="${h - 8}" text-anchor="${v === 50 ? "end" : "middle"}">${v}%</text>`).join("")
    + `<line x1="${x(k)}" x2="${x(k)}" y1="${top}" y2="${h - bottom}" stroke="var(--ink)" opacity=".4"/><path class="line" pathLength="1" d="${path(series.random)}" fill="none" stroke="#fff" stroke-width="4"/><path class="line" pathLength="1" d="${path(series.model)}" fill="none" stroke="var(--cold)" stroke-width="4" stroke-linejoin="round"/><circle cx="${x(k)}" cy="${y(series.model[k - 1])}" r="8" fill="var(--warm)" stroke="var(--ink)" stroke-width="2.500"/>`
    + series.model.map((v, i) => `<rect x="${x(i + 0.5)}" y="0" width="${(w - left - right) / 50}" height="${h}" fill="transparent" data-tip="Contact ${i + 1}%\n${short(v)} net, ${short(series.random[i])} at random"/>`).join("");
});
listen(["b-contact", "b-save", "b-months", "b-people", "b-cost", "b-worth"], "input", () => plan());
$("b-best").addEventListener("click", () => {
  const top = Math.max(...series.model), k = series.model.indexOf(top) + 1;
  tween("best", number("b-contact"), k, 700, v => {
    $("b-contact").value = Math.round(v);
    found = Math.round(v) === k;
    if (found) $("b-note").textContent = top > 0 ? `Contact the riskiest ${k}% for the highest net value: ${short(top)}.` : "No size makes money with these numbers. A cheaper or better offer might.";
    plan();
  });
});

/* ---------- You against the model ---------- */

const play = { round: 0 };
function game() {
  $("game").hidden = R.duels.length < 5;
  if (R.duels.length < 5) return;
  Object.assign(play, { round: 0, you: 0, model: 0, order: R.duels.map(d => [Math.random(), d]).sort((a, b) => a[0] - b[0]).slice(0, 10).map(d => d[1]) });
  $("g-seats").innerHTML = "<li></li>".repeat(play.order.length);
  $("g-you").textContent = $("g-model").textContent = 0;
  deal();
}
function deal() {
  play.pair = play.order[play.round];
  $("duel").innerHTML = play.pair.map((p, i) => `<button type="button" class="pass" data-i="${i}"><span class="who"><span>Customer ${"AB"[i]}</span>${PERSON}</span><span class="facts">${R.show.map(n => `<span>${esc(human(n))}<b>${esc(word(n, p.values[n]))}</b></span>`).join("")}<span class="stamp">Did they leave?</span></span></button>`).join("");
  $("g-say").textContent = `Pair ${play.round + 1} of ${play.order.length}. Who left?`;
  $("g-next").hidden = true;
}
function point(id, value) { $(id).textContent = value; $(id).classList.remove("up"); void $(id).offsetWidth; $(id).classList.add("up"); }
$("duel").addEventListener("click", event => {
  const card = event.target.closest(".pass");
  if (!card || card.disabled) return;
  const { pair } = play, yours = pair[card.dataset.i].left === 1, its = pair[pair[0].risk >= pair[1].risk ? 0 : 1].left === 1;
  [...$("duel").children].forEach((el, i) => { el.disabled = true; el.classList.add(pair[i].left ? "left" : "stayed"); el.querySelector(".stamp").innerHTML = `${pair[i].left ? "Left" : "Stayed"}<b>Model said ${pct(pair[i].risk)}</b>`; });
  if (yours) point("g-you", ++play.you);
  if (its) point("g-model", ++play.model);
  $("g-seats").children[play.round++].className = yours ? "won" : "lost";
  const over = play.round === play.order.length, [gone, stayed] = [...pair].sort((a, b) => b.left - a.left).map(p => judge(p.values)), clue = R.model.specs.map((_, f) => f).sort((a, b) => (gone.phi[b] - stayed.phi[b]) - (gone.phi[a] - stayed.phi[a]))[0];
  const hint = document.createElement("small");
  hint.textContent = `Biggest clue about the leaver: ${inWords(R.model.specs[clue], gone.get, gone.x[clue])}.`;
  $("g-say").replaceChildren(over ? `${play.you > play.model ? "You beat the model" : play.you === play.model ? "A draw" : "The model wins"}, ${play.you} to ${play.model}. Over every possible pair it is right ${pct(R.test.auc)} of the time.` : yours && its ? "You both spotted it." : yours ? "You got it. The model missed." : its ? "The model spotted it. You missed." : "You both missed. This one was hard to spot.", hint);
  $("g-next").textContent = over ? "Play again" : "Next pair";
  $("g-next").hidden = false;
  $("g-next").focus({ preventScroll: true });
  $("g-next").scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
});
$("g-next").addEventListener("click", () => play.round === play.order.length ? game() : deal());

/* ---------- Proof ---------- */

// Measured with benchmark/compare.py (first two, six splits each) and cli.js (the rest).
const TESTS = [
  { auc: "86.5%", name: "Bank customers", text: "10,002 rows. XGBoost, the usual expert choice, also gets 86.5%." },
  { auc: "84.6%", name: "Telecom customers", text: "7,043 rows. XGBoost gets 84.9%, a gap smaller than the swing from one split to the next." },
  { auc: "75.8%", name: "A real shop's order lines", text: "1,067,371 lines in a 95 MB file, done in 11 seconds. Tested on a later period." },
  { auc: "4 of 4", name: "Answers hidden in the file", text: "A 52-column table where four columns give the result away. All four were caught, and a fifth got a warning." },
  { auc: "4.4 min", name: "23 million payments", text: "A 1.8 GB log from the command line. A speed test only: people on yearly plans look silent without having left." },
];
$("tests").innerHTML = TESTS.map(t => `<div><strong>${t.auc}</strong><b>${t.name}</b><p>${t.text}</p></div>`).join("");
$("copy-command").addEventListener("click", () => copy($("command").textContent, () => { $("copy-command").textContent = "Copied"; setTimeout(() => { $("copy-command").textContent = "Copy"; }, 1500); }, () => getSelection().selectAllChildren($("command"))));

sample("telecom");
