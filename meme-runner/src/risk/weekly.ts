import type { Config } from '../config/index.js';
import type { Db } from '../state/db.js';
import { fit, predict, auc, vec, type Model } from './model.js';

export interface ModelReport { text: string; recommend: boolean; labeled: number; }

/** Weekly: train on everything older than 7 days (walk-forward, past data only), score the last 7 unseen days against the hand-weight score. */
export function modelReport(db: Db, cfg: Config, now: number): ModelReport {
  const m = cfg.risk.model;
  const rows = db.d.prepare('SELECT ts, raw, risk_hand, dumped FROM candidates WHERE dumped IS NOT NULL ORDER BY ts').all() as { ts: number; raw: string; risk_hand: number; dumped: number }[];
  if (rows.length < m.minLabeled) return { text: `risk model: ${rows.length}/${m.minLabeled} labeled candidates, not enough yet. Hand weights stay.`, recommend: false, labeled: rows.length };
  const cut = now - 7 * 86_400_000;
  const train = rows.filter((r) => r.ts < cut), test = rows.filter((r) => r.ts >= cut);
  if (train.length < m.minLabeled || test.length < 20) return { text: `risk model: ${train.length} train / ${test.length} test labeled (need ${m.minLabeled} / 20). Hand weights stay.`, recommend: false, labeled: rows.length };
  const model: Model = fit(train.map((r) => vec(JSON.parse(r.raw))), train.map((r) => r.dumped), m.l2);
  const aucHand = auc(test.map((r) => r.risk_hand), test.map((r) => r.dumped));
  const aucModel = auc(test.map((r) => predict(model, vec(JSON.parse(r.raw)))), test.map((r) => r.dumped));
  // the model that would be switched on is trained on ALL labeled data
  db.kvSet('risk_model', JSON.stringify(fit(rows.map((r) => vec(JSON.parse(r.raw))), rows.map((r) => r.dumped), m.l2)));
  const recommend = Number.isFinite(aucHand) && Number.isFinite(aucModel) && aucModel - aucHand >= m.aucMargin;
  return { labeled: rows.length, recommend, text: `risk model (walk-forward, ${train.length} train / ${test.length} unseen): AUC hand weights ${aucHand.toFixed(3)} vs model ${aucModel.toFixed(3)}. ` +
    (recommend ? `Model is better by >= ${m.aucMargin}. Recommend switching: \`/bot riskmodel on\` (admin). Not switched without your OK.` : 'No switch recommended.') };
}
