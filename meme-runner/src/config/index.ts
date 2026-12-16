import fs from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';

const num = z.number();
const PresetSchema = z.object({
  sizeMult: num, stopK: num, stopMinPct: num, stopMaxPct: num,
  tp1X: num, tp1Fraction: num,
  tp2X: num, tp2Pct: num, tp3X: num, tp3Pct: num,
  trailPct: num, timeStopMin: num, preTp1TimeStopMin: num,
});
const RiskSchema = z.object({
  poolDays: num, minPool: num,
  weights: z.record(num),
  buckets: z.object({ low: num, medium: num, high: num }),   // upper edges; >= high => skip
  ranges: z.record(z.tuple([num, num])),                     // [safe, dangerous] while the 7-day pool is too small
  model: z.object({ useByDefault: z.boolean(), minLabeled: num, aucMargin: num, dumpDropPct: num, dumpWindowMin: num, dumpReachX: num, l2: num }),
});
export type PresetCfg = z.infer<typeof PresetSchema>;
export type RiskCfg = z.infer<typeof RiskSchema>;
export const ConfigSchema = z.object({
  mode: z.literal('paper'),
  feed: z.object({
    fastProgressPct: num.default(75),   // coins at or above this progress are read every 1 s instead of every 3 s
    tradeSource: z.enum(['onchain', 'pumpportal']),
    silentAlertSec: num, watchProgressPct: num, watchDropAfterMin: num,
  }),
  curve: z.object({
    initialVirtualToken: z.string(), initialVirtualSol: z.string(),
    initialRealToken: z.string(), totalSupply: z.string(), feeBpsTotal: num,
  }),
  pool: z.object({ feeBpsTotal: num, tiers: z.array(z.object({ fromSol: num, bps: num })) }),
  rpc: z.object({
    limits: z.record(num), bucketFraction: num, backoffMs: z.array(num),
    cacheTtlSec: z.object({ holders: num }),
  }),
  latency: z.object({
    floorEntryMs: num,
    defaults: z.object({ feedMs: num, decisionMs: num, rttMs: num }),
    landMsWorst: num, failRate: num, panicMultiplier: num,
  }),
  filters: z.object({
    candidateProgressPct: num, devMaxPct: num, top10MaxPct: num, sniperSlots: num,
    sniperMaxPct: num, bundleMaxBuysPerSlot: num, minMinutesTo85: num, sameSizeMaxPct: num,
    softKills: z.boolean().default(false),   // true: top10 does not reject, it only feeds the risk score (and is logged as wouldKill)
  }),
  scoring: z.object({
    tickSec: num, windowMin: num, entryThreshold: num, maxOpenPositions: num,
    weights: z.record(num),
  }),
  paper: z.object({
    sizeSol: num, startBalanceSol: num, slippageEntryPct: num, slippagePanicPct: num,
    priorityFeeSol: num, tipEntrySol: num, tipPanicSol: num,
  }),
  exits: z.object({
    firstTakeX: num,
    ladder: z.array(z.object({ x: num, pct: num })),
    trailPct: num, timeStopMin: num, hardStopPct: num, panicDevSell: z.boolean(),
    panicTop5SellPct: num, panicLiqDropPct: num, panicLiqDropSec: num,
  }),
  slack: z.object({ minIntervalMs: num, heartbeatHours: num }),
  risk: RiskSchema,
  presets: z.object({ low: PresetSchema, medium: PresetSchema, high: PresetSchema }),
  swing: z.object({ candles: num, minCandles: num, defaultPct: num }),
  beBuffer: z.object({ defaultPct: num, minPct: num, maxPct: num, minSamples: num }),
  exposure: z.object({ maxSol: num }),
  strategies: z.array(z.enum(['presets', 'baseline', 'medium_for_all', 'zero_delay'])),
});
export type Config = z.infer<typeof ConfigSchema>;

export function parseConfig(text: string): Config {
  const r = ConfigSchema.safeParse(YAML.parse(text));
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`config.yaml invalid: ${msg}`);
  }
  return r.data;
}

export function loadConfig(path = 'config.yaml'): Config {
  return parseConfig(fs.readFileSync(path, 'utf8'));
}

/** Secrets are optional at boot: missing ones disable that provider, never crash. */
export function loadEnv(env: NodeJS.ProcessEnv = process.env) {
  return {
    shyft: env.SHYFT_API_KEY || '', alchemy: env.ALCHEMY_API_KEY || '', helius: env.HELIUS_API_KEY || '',
    slackWebhook: env.SLACK_WEBHOOK_URL || '',
    slackBotToken: env.SLACK_BOT_TOKEN || '', slackAppToken: env.SLACK_APP_TOKEN || '',
    slackAdmins: (env.SLACK_ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
    pumpportalKey: env.PUMPPORTAL_API_KEY || '',
  };
}
