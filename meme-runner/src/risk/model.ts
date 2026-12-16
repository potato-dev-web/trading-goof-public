import { FEATURES, type FeatureName, type RawFeatures } from './score.js';

export interface Model { names: FeatureName[]; mean: number[]; std: number[]; w: number[]; b: number; n: number; }

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

export function vec(raw: Partial<RawFeatures>): (number | null)[] { return FEATURES.map((n) => { const v = raw[n]; return v == null || !Number.isFinite(v) ? null : v; }); }

/** Logistic regression, standardized features, L2. Unmeasured values are imputed with the training mean (= 0 after standardizing). */
export function fit(X: (number | null)[][], y: number[], l2: number, iters = 600, lr = 0.2): Model {
  const d = FEATURES.length, n = X.length;
  const mean = new Array(d).fill(0), std = new Array(d).fill(0);
  for (let j = 0; j < d; j++) {
    const col = X.map((r) => r[j]).filter((v): v is number => v !== null);
    if (col.length < 2) continue;
    mean[j] = col.reduce((a, b) => a + b, 0) / col.length;
    std[j] = Math.sqrt(col.reduce((a, b) => a + (b - mean[j]) ** 2, 0) / col.length);
  }
  const Z = X.map((r) => r.map((v, j) => (v === null || std[j] === 0 ? 0 : (v - mean[j]) / std[j])));
  const w = new Array(d).fill(0); let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0); let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b; for (let j = 0; j < d; j++) z += w[j] * Z[i][j];
      const e = sigmoid(z) - y[i];
      for (let j = 0; j < d; j++) gw[j] += e * Z[i][j]; gb += e;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / n + (l2 * w[j]) / n);
    b -= lr * (gb / n);
  }
  return { names: [...FEATURES], mean, std, w, b, n };
}

export function predict(m: Model, row: (number | null)[]): number {
  let z = m.b;
  for (let j = 0; j < m.w.length; j++) { const v = row[j]; if (v === null || m.std[j] === 0) continue; z += m.w[j] * ((v - m.mean[j]) / m.std[j]); }
  return sigmoid(z);
}

/** Rank AUC with tie handling: P(score of a dumped coin > score of a non-dumped one). NaN if one class is missing. */
export function auc(scores: number[], labels: number[]): number {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  const rank = new Array(scores.length).fill(0);
  for (let i = 0; i < idx.length;) {
    let j = i; while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const r = (i + j) / 2 + 1; for (let k = i; k <= j; k++) rank[idx[k]] = r; i = j + 1;
  }
  const pos = labels.filter((l) => l === 1).length, neg = labels.length - pos;
  if (!pos || !neg) return NaN;
  let sumPos = 0; labels.forEach((l, i) => { if (l === 1) sumPos += rank[i]; });
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}
