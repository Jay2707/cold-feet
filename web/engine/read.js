// Reads what a company exports: CSV, TSV, semicolon or pipe files, gzip, JSON, JSON lines and Excel.
// Files are streamed, so a file larger than memory still works. `file` is any Blob with a name.

const SEPARATORS = [",", ";", "\t", "|"];
const STUCK = 8e6; // characters without a finished row

/** Returns { format, header, rows() }. rows() yields batches of string arrays and can be called again. */
export async function open(file, onBytes = () => {}) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (!file.size) throw new Error("This file is empty.");
  if (head[0] === 0x50 && head[1] === 0x4b) return excel(file, onBytes);
  if (head[0] === 0xd0 && head[1] === 0xcf) throw new Error("This is an old Excel file (.xls). Save it as .xlsx or CSV and try again.");
  if (head[0] === 0x50 && head[1] === 0x41 && head[2] === 0x52) throw new Error("Parquet files are not supported. Export the table as CSV and try again.");

  const gzip = head[0] === 0x1f && head[1] === 0x8b;
  const bytes = report => chunks(gzip ? file.stream().pipeThrough(new DecompressionStream("gzip")) : file.stream(), gzip ? () => {} : report);
  let first;
  for await (const chunk of bytes(() => {})) { first = chunk; break; }
  const encoding = sniffEncoding(first);
  const text = report => decode(bytes(report), encoding);
  const start = new TextDecoder(encoding).decode(first).replace(/^\ufeff/, "");

  if (/^\s*[[{]/.test(start)) return json(text, onBytes);
  const separator = sniffSeparator(start), sample = parse(start, separator).rows.slice(0, 50);
  if (!sample.length) sample.push(...parse(start + "\n", separator).rows);
  if (!sample.length) throw new Error("No rows found in this file.");
  const { header, skip } = findHeader(sample);
  return {
    format: { ",": "CSV", ";": "CSV with semicolons", "\t": "Tab separated", "|": "Pipe separated" }[separator] + (gzip ? ", gzip" : ""),
    separator, header,
    async *rows() {
      let left = skip;
      for await (const rows of delimited(text(onBytes), separator)) {
        const drop = Math.min(left, rows.length);
        left -= drop;
        yield drop ? rows.slice(drop) : rows;
      }
    },
  };
}

async function* chunks(stream, report) {
  const reader = stream.getReader(); // Safari cannot loop over a stream directly
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      report(value.length);
      yield value;
    }
  } finally { reader.cancel().catch(() => {}); }
}

async function* decode(source, encoding) {
  const decoder = new TextDecoder(encoding);
  for await (const chunk of source) yield decoder.decode(chunk, { stream: true });
  yield decoder.decode();
}

function sniffEncoding(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true }); return "utf-8"; }
  catch { return "windows-1252"; }
}

function sniffSeparator(text) {
  let best = ",", top = 0;
  for (const separator of SEPARATORS) {
    const widths = parse(text, separator).rows.slice(0, 50).map(r => r.length).sort((a, b) => a - b);
    const usual = widths[widths.length >> 1] ?? 0;
    const score = usual > 1 ? usual * widths.filter(w => w === usual).length / widths.length : 0;
    if (score > top) { top = score; best = separator; }
  }
  return best;
}

/** Skips title lines above the table, and names the columns when the file has no header. */
function findHeader(sample) {
  const widths = sample.map(r => r.length), usual = [...widths].sort((a, b) => a - b)[widths.length >> 1];
  const at = Math.max(0, widths.findIndex(w => w >= usual)), cells = sample[at].map(c => c.trim());
  const numeric = cells.filter(c => c !== "" && !Number.isNaN(+c)).length;
  const bare = numeric > cells.length / 2;
  return { header: unique(bare ? cells.map((_, i) => `Column ${i + 1}`) : cells), skip: bare ? at : at + 1 };
}

function unique(names) {
  const seen = new Map();
  return names.map((name, i) => {
    const base = name.replace(/^\ufeff/, "").trim() || `Column ${i + 1}`, n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base} ${n}` : base;
  });
}

async function* delimited(source, separator) {
  let rest = "", first = true;
  for await (const text of source) {
    rest += first ? text.replace(/^\ufeff/, "") : text;
    first = false;
    const { rows, used } = parse(rest, separator);
    rest = rest.slice(used);
    if (rest.length > STUCK) throw new Error("A quote mark is opened and never closed, so the rows cannot be told apart.");
    if (rows.length) yield rows;
  }
  if (rest.trim()) {
    const { rows } = parse(rest + "\n", separator);
    if (!rows.length) throw new Error("A quote mark is opened and never closed, so the rows cannot be told apart.");
    yield rows;
  }
}

/** Parses every complete row in `text`; `used` is where the unfinished one starts. */
export function parse(text, separator) {
  const rows = [], n = text.length, sep = separator.charCodeAt(0);
  let row = [], i = 0, used = 0;
  while (i < n) {
    let value, c;
    if (text.charCodeAt(i) === 34) {
      let from = i + 1;
      value = "";
      for (;;) {
        const quote = text.indexOf('"', from);
        if (quote < 0 || quote + 1 >= n) return { rows, used };
        const doubled = text.charCodeAt(quote + 1) === 34;
        value += text.slice(from, doubled ? quote + 1 : quote);
        if (!doubled) { i = quote + 1; break; }
        from = quote + 2;
      }
      while (i < n && (c = text.charCodeAt(i)) !== sep && c !== 10 && c !== 13) i++;
    } else {
      const from = i;
      while (i < n && (c = text.charCodeAt(i)) !== sep && c !== 10 && c !== 13) i++;
      value = text.slice(from, i);
    }
    if (i >= n) break;
    row.push(value);
    if (c === sep) { i++; continue; }
    if (c === 13) {
      if (i + 1 >= n) break;
      if (text.charCodeAt(i + 1) === 10) i++;
    }
    used = ++i;
    if (row.length > 1 || row[0].trim() !== "") rows.push(row);
    row = [];
  }
  return { rows, used };
}

/* ---------- JSON ---------- */

// shortcut: JSON is held in memory whole, so very large exports should be CSV.
async function json(text, onBytes) {
  let all = "";
  for await (const part of text(onBytes)) all += part;
  let records;
  try {
    const data = JSON.parse(all);
    records = Array.isArray(data) ? data : Object.values(data).find(Array.isArray) ?? [data];
  } catch {
    try { records = all.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
    catch { throw new Error("This looks like JSON but could not be read. It should be a list of records, or one record per line."); }
  }
  const flat = records.map(record => flatten(record)), header = [...new Set(flat.slice(0, 2000).flatMap(Object.keys))];
  if (!header.length) throw new Error("No records found in this JSON file.");
  return { format: "JSON", separator: ",", header, async *rows() { for (let i = 0; i < flat.length; i += 5000) yield flat.slice(i, i + 5000).map(r => header.map(h => r[h] ?? "")); } };
}

function flatten(record, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(record ?? {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) flatten(value, `${prefix}${key}.`, out);
    else out[prefix + key] = value === null ? "" : Array.isArray(value) ? value.join(" ") : String(value);
  }
  return out;
}

/* ---------- Excel ---------- */

async function excel(file, onBytes) {
  const entries = await unzip(file), names = [...entries.keys()];
  const whole = async name => { let s = ""; if (entries.has(name)) for await (const part of decode(chunks(entries.get(name).stream(), () => {}), "utf-8")) s += part; return s; };
  const sheets = names.filter(n => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort((a, b) => entries.get(b).size - entries.get(a).size);
  if (!sheets.length) throw new Error("This zip file is not an Excel workbook. Unzip it and add the file inside.");
  const strings = [...(await whole("xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map(m => cellText(m[1] ?? ""));
  const styles = await whole("xl/styles.xml");
  const dated = new Set([14, 15, 16, 17, 22, ...[...styles.matchAll(/<numFmt [^>]*?numFmtId="(\d+)"[^>]*?formatCode="([^"]*)"/g)].filter(m => /[dy]/i.test(m[2].replace(/\[[^\]]*\]|&quot;.*?&quot;|\\./g, ""))).map(m => +m[1])]);
  const dates = [...(styles.match(/<cellXfs[\s\S]*?<\/cellXfs>/)?.[0] ?? "").matchAll(/<xf [^>]*?numFmtId="(\d+)"/g)].map(m => dated.has(+m[1]));

  async function* sheet(name, report) {
    let rest = "", batch = [];
    for await (const part of decode(chunks(entries.get(name).stream(), () => {}), "utf-8")) {
      rest += part;
      let from = 0, end;
      while ((end = rest.indexOf("</row>", from)) >= 0) { const row = cells(rest.slice(from, end)); if (row.some(c => c !== "")) batch.push(row); from = end + 6; }
      rest = rest.slice(from);
      if (batch.length > 2000) { yield batch; batch = []; }
    }
    report(entries.get(name).size);
    if (batch.length) yield batch;
  }
  function cells(xml) {
    const row = [];
    for (const [, letters, attributes, inner = ""] of xml.matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const at = [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1, type = attributes.match(/ t="(\w+)"/)?.[1], value = inner.match(/<v[^>]*>([\s\S]*?)<\/v>/)?.[1] ?? "";
      while (row.length < at) row.push("");
      row[at] = type === "s" ? strings[+value] ?? "" : type === "inlineStr" ? cellText(inner) : type === "b" ? (value === "1" ? "true" : "false") : type === "str" ? unescape(value)
        : value !== "" && dates[+(attributes.match(/ s="(\d+)"/)?.[1] ?? -1)] ? new Date(Math.round((+value - 25569) * 86400) * 1000).toISOString().slice(0, 19).replace("T00:00:00", "") : value;
    }
    return row;
  }

  const sample = async name => { for await (const batch of sheet(name, () => {})) return batch.slice(0, 50); return []; };
  const { header, skip } = findHeader(await sample(sheets[0]).then(s => { if (!s.length) throw new Error("The workbook has no rows."); return s; }));
  const alike = [];
  for (const name of sheets) { const s = await sample(name); if (s.length && findHeader(s).header.join("\n") === header.join("\n")) alike.push(name); }
  return {
    format: alike.length > 1 ? `Excel, ${alike.length} sheets` : "Excel", separator: ",", header,
    async *rows() {
      for (const name of alike.sort()) {
        let left = skip;
        for await (const batch of sheet(name, onBytes)) { const drop = Math.min(left, batch.length); left -= drop; yield batch.slice(drop); }
      }
    },
  };
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = s => s.includes("&") ? s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : ENTITIES[name] ?? all) : s;
const cellText = xml => unescape([...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => m[1]).join(""));

/** Name → { size, stream() } for each file in a zip, inflating with the platform's own decoder. */
async function unzip(file) {
  const tail = new DataView(await file.slice(Math.max(0, file.size - 66000)).arrayBuffer());
  let at = tail.byteLength - 22;
  while (at >= 0 && tail.getUint32(at, true) !== 0x06054b50) at--;
  if (at < 0) throw new Error("This Excel file is damaged and could not be opened.");
  const size = tail.getUint32(at + 12, true), offset = tail.getUint32(at + 16, true);
  const directory = await file.slice(offset, offset + size).arrayBuffer(), view = new DataView(directory), out = new Map();
  for (let p = 0; p + 46 <= size && view.getUint32(p, true) === 0x02014b50;) {
    const method = view.getUint16(p + 10, true), packed = view.getUint32(p + 20, true), name = view.getUint16(p + 28, true), local = view.getUint32(p + 42, true);
    const skip = new DataView(await file.slice(local + 26, local + 30).arrayBuffer()), begin = local + 30 + skip.getUint16(0, true) + skip.getUint16(2, true);
    const body = file.slice(begin, begin + packed);
    out.set(new TextDecoder().decode(new Uint8Array(directory, p + 46, name)), { size: packed, stream: () => method ? body.stream().pipeThrough(new DecompressionStream("deflate-raw")) : body.stream() });
    p += 46 + name + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return out;
}
