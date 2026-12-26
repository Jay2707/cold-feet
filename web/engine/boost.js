// Gradient boosted trees with exact reasons, for tables of numbers with gaps.
// Trees are stored as [feature, threshold or leaf value, left, right, missing goes left, cover].

const MAX_BINS = 128, LEAF = -1;

export const sigmoid = z => 1 / (1 + Math.exp(-z));

/** Small seeded generator, so the same file always gives the same answer. */
export function random(seed) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** Cut points at even shares of the known values. */
function cutPoints(column, rows) {
  const step = Math.max(1, Math.floor(rows.length / 30000)), known = [];
  for (let i = 0; i < rows.length; i += step) if (!Number.isNaN(column[rows[i]])) known.push(column[rows[i]]);
  const sorted = Float32Array.from(known).sort(), cuts = [];
  for (let b = 1; b < MAX_BINS; b++) {
    const value = sorted[Math.floor(b * sorted.length / MAX_BINS)];
    if (value > (cuts.length ? cuts.at(-1) : sorted[0])) cuts.push(value);
  }
  return Float32Array.from(cuts);
}

/** 0 for missing, otherwise 1 + how many cuts the value has passed. */
function toBins(column, cuts) {
  const out = new Uint8Array(column.length);
  for (let i = 0; i < column.length; i++) {
    const v = column[i];
    if (Number.isNaN(v)) continue;
    let low = 0, high = cuts.length;
    while (low < high) { const mid = low + high >> 1; if (cuts[mid] <= v) low = mid + 1; else high = mid; }
    out[i] = low + 1;
  }
  return out;
}

/**
 * columns: Float32Array per feature, NaN for missing. y: 0 or 1 per row.
 * Grows trees on `train` until the loss on `valid` stops improving.
 */
export function train(columns, y, train, valid, { depth = 4, eta = 0.07, rounds = 500, patience = 30, minChild = 4, rowShare = 0.8, columnShare = 0.7, lambda = 1, seed = 1, onRound } = {}) {
  const next = random(seed), F = columns.length, n = y.length, W = MAX_BINS + 1;
  const cuts = columns.map(c => cutPoints(c, train)), bins = columns.map((c, f) => toBins(c, cuts[f]));
  const mean = train.reduce((s, i) => s + y[i], 0) / train.length, base = Math.log(mean / (1 - mean));
  const margin = new Float64Array(n).fill(base), g = new Float64Array(n), h = new Float64Array(n);
  const gain = new Float64Array(F), trees = [], spare = [];
  const take = () => spare.pop()?.fill(0) ?? new Float64Array(F * W * 2);
  const order = new Int32Array(train.length), swap = new Int32Array(train.length);
  let best = { loss: Infinity, trees: 0 }, losses = [];

  for (let round = 0; round < rounds; round++) {
    let rows = 0;
    for (const i of train) {
      if (next() >= rowShare) continue;
      const p = sigmoid(margin[i]);
      g[i] = p - y[i]; h[i] = p * (1 - p);
      order[rows++] = i;
    }
    let used = [...Array(F).keys()].filter(() => next() < columnShare);
    if (!used.length) used = [Math.floor(next() * F)];
    const tree = [[], [], [], [], [], []];

    const count = (from, to) => {
      const hist = take();
      for (const f of used) {
        const bin = bins[f], o = f * W * 2;
        for (let k = from; k < to; k++) { const i = order[k], b = o + bin[i] * 2; hist[b] += g[i]; hist[b + 1] += h[i]; }
      }
      return hist;
    };
    const grow = (from, to, level, hist) => {
      const node = tree[0].length;
      let G = 0, H = 0;
      for (let b = used[0] * W * 2, end = b + W * 2; b < end; b += 2) { G += hist[b]; H += hist[b + 1]; }
      [LEAF, -eta * G / (H + lambda), LEAF, LEAF, 1, H].forEach((v, k) => tree[k].push(v));
      let top = 1e-6, f = -1, cut = 0, left = 1;
      if (level < depth && H >= 2 * minChild) {
        const parent = G * G / (H + lambda);
        for (const u of used) {
          const o = u * W * 2, missG = hist[o], missH = hist[o + 1];
          let sumG = 0, sumH = 0;
          for (let b = 1; b <= cuts[u].length; b++) {
            sumG += hist[o + b * 2]; sumH += hist[o + b * 2 + 1];
            for (let way = missH > 0 ? 0 : 1; way < 2; way++) {
              const lg = sumG + way * missG, lh = sumH + way * missH, rg = G - lg, rh = H - lh;
              if (lh < minChild || rh < minChild) continue;
              const score = lg * lg / (lh + lambda) + rg * rg / (rh + lambda) - parent;
              if (score > top) { top = score; f = u; cut = b; left = missH > 0 ? way : +(lh >= rh); }
            }
          }
        }
      }
      if (f < 0) { spare.push(hist); return node; }
      gain[f] += top;
      const bin = bins[f];
      let a = from, b = 0;
      for (let k = from; k < to; k++) { const i = order[k]; if (bin[i] ? bin[i] <= cut : left) order[a++] = i; else swap[b++] = i; }
      for (let k = 0; k < b; k++) order[a + k] = swap[k];
      const smallLeft = a - from <= to - a, small = smallLeft ? count(from, a) : count(a, to);
      for (const u of used) for (let k = u * W * 2, end = k + W * 2; k < end; k++) hist[k] -= small[k];
      tree[0][node] = f; tree[1][node] = cuts[f][cut - 1]; tree[4][node] = left;
      tree[2][node] = grow(from, a, level + 1, smallLeft ? small : hist);
      tree[3][node] = grow(a, to, level + 1, smallLeft ? hist : small);
      return node;
    };
    if (rows < 2) break;
    grow(0, rows, 0, count(0, rows));
    trees.push(tree);

    const [feature, value, lefts, rights, missing] = tree, codes = feature.map((f, k) => f < 0 ? 0 : cuts[f].indexOf(value[k]) + 1);
    const add = i => { let k = 0; while (feature[k] >= 0) { const c = bins[feature[k]][i]; k = (c ? c <= codes[k] : missing[k]) ? lefts[k] : rights[k]; } margin[i] += value[k]; };
    train.forEach(add);
    let loss = 0;
    for (const i of valid) { add(i); const z = margin[i]; loss += Math.log1p(Math.exp(-Math.abs(z))) + (y[i] ? Math.max(0, -z) : Math.max(0, z)); }
    loss /= valid.length;
    losses.push(loss);
    if (loss < best.loss) best = { loss, trees: trees.length };
    onRound?.(trees.length, loss);
    if (trees.length - best.trees >= patience) break;
  }
  return { base, trees: trees.slice(0, best.trees), gain, loss: best.loss, losses };
}

/* ---------- Scoring ---------- */

const goesLeft = (tree, k, x) => { const v = x[tree[0][k]]; return Number.isNaN(v) ? !!tree[4][k] : v < Math.fround(tree[1][k]); };

/** Log-odds for one row of feature values. */
export function margin(model, x) {
  let sum = model.base;
  for (const tree of model.trees) {
    let k = 0;
    while (tree[2][k] >= 0) k = goesLeft(tree, k, x) ? tree[2][k] : tree[3][k];
    sum += tree[1][k];
  }
  return sum;
}
export const predict = (model, x) => sigmoid(margin(model, x));

/**
 * Exact Shapley values for trees, in log-odds. The value a leaf gives each feature depends only
 * on which of the path's conditions the row meets, so every case is worked out once up front.
 * Returns x => Float64Array of one contribution per feature, then the average.
 */
export function explainer({ base, trees, width }) {
  const plans = [];
  let average = base;
  for (const tree of trees) {
    const [feature, value, left, right, , cover] = tree, leaves = [];
    const walk = (k, path) => {
      if (left[k] < 0) {
        const slots = [...new Set(path.map(e => e.f))], m = slots.length, zero = slots.map(f => path.filter(e => e.f === f).reduce((p, e) => p * e.share, 1));
        average += value[k] * zero.reduce((a, b) => a * b, 1);
        if (!m) return;
        const table = new Float32Array((1 << m) * m), weight = Array.from({ length: m }, (_, s) => factorial(s) * factorial(m - 1 - s) / factorial(m));
        for (let met = 0; met < 1 << m; met++) for (let i = 0; i < m; i++) {
          let poly = [1];
          for (let j = 0; j < m; j++) if (j !== i) { const one = met >> j & 1, grown = new Array(poly.length + 1).fill(0); poly.forEach((c, s) => { grown[s] += c * zero[j]; grown[s + 1] += c * one; }); poly = grown; }
          table[met * m + i] = value[k] * ((met >> i & 1) - zero[i]) * poly.reduce((sum, c, s) => sum + c * weight[s], 0);
        }
        leaves.push({ slots, table, edges: path.map(e => [e.k, e.left, 1 << slots.indexOf(e.f)]) });
        return;
      }
      for (const side of [left, right]) walk(side[k], [...path, { k, f: feature[k], left: side === left, share: cover[side[k]] / cover[k] }]);
    };
    walk(0, []);
    plans.push({ tree, leaves, inner: feature.map((_, k) => k).filter(k => left[k] >= 0), side: [] });
  }
  return x => {
    const phi = new Float64Array(width + 1);
    phi[width] = average;
    for (const { tree, leaves, inner, side } of plans) {
      for (const k of inner) side[k] = goesLeft(tree, k, x);
      for (const { slots, table, edges } of leaves) {
        const m = slots.length;
        let met = (1 << m) - 1;
        for (const [k, l, bit] of edges) if (side[k] !== l) met &= ~bit;
        for (let i = 0; i < m; i++) phi[slots[i]] += table[met * m + i];
      }
    }
    return phi;
  };
}
const factorial = n => n < 2 ? 1 : n * factorial(n - 1);

/* ---------- Checks ---------- */

/** Chance that a random leaver scores above a random stayer. */
export function auc(scores, y, rows) {
  const sorted = [...rows].sort((a, b) => scores[a] - scores[b]);
  let ranks = 0, pos = 0;
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && scores[sorted[j]] === scores[sorted[i]]) j++;
    for (let k = i; k < j; k++) if (y[sorted[k]]) { ranks += (i + j + 1) / 2; pos++; }
    i = j;
  }
  const neg = sorted.length - pos;
  return pos && neg ? (ranks - pos * (pos + 1) / 2) / (pos * neg) : 0.5;
}

/** Hanley-McNeil 95% half-width. */
export function aucError(a, pos, neg) {
  const q1 = a / (2 - a), q2 = 2 * a * a / (1 + a);
  return 1.96 * Math.sqrt((a * (1 - a) + (pos - 1) * (q1 - a * a) + (neg - 1) * (q2 - a * a)) / (pos * neg));
}
