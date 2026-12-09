import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const ThresholdsSchema = z.object({
  version: z.string(),
  calibratedAt: z.string(),
  calibrationNotes: z.string(),
  access: z.object({
    blockOnDefaultFrozen: z.boolean(),
    blockOnPaused: z.boolean(),
    unknownOnActiveTransferHook: z.boolean(),
    warnOnPausable: z.boolean(),
    warnOnPermanentDelegate: z.boolean(),
    warnOnFreezeAuthority: z.boolean(),
    warnOnMintAuthority: z.boolean(),
    warnTop10HoldersPct: z.number().min(0).max(100),
    warnGtScoreBelow: z.number().min(0).max(100),
  }),
  entry: z.object({
    stalePool24hVolumeUsd: z.number().nonnegative(),
    staleLastTradeAgeHours: z.number().positive(),
    blockedFreeBorrowLiquidityUsd: z.number().nonnegative(),
    warnFreeBorrowLiquidityUsd: z.number().nonnegative(),
    blockedBorrowUtilizationPct: z.number().min(0).max(100),
    warnBorrowUtilizationPct: z.number().min(0).max(100),
    blockedPoolVsNavAbsPct: z.number().nonnegative(),
    warnPoolVsNavAbsPct: z.number().nonnegative(),
  }),
  exit: z.object({
    blockedExitCoveragePct: z.number().min(0).max(100),
    warnExitCoveragePct: z.number().min(0).max(100),
    blockedPriceImpactPct: z.number().min(0).max(100),
    warnPriceImpactPct: z.number().min(0).max(100),
    blockedEffectiveDiscountVsNavPct: z.number().max(0),
    warnEffectiveDiscountVsNavPct: z.number().max(0),
    warnWorst90dWickPct: z.number().max(0),
    standardQuoteSizesUsd: z.array(z.number().positive()).min(1),
  }),
  routing: z.object({
    unknownAccessGoesTo: z.enum(['WATCH', 'HUMAN_REVIEW']),
    unknownExitGoesTo: z.enum(['WATCH', 'HUMAN_REVIEW']),
    unknownEntryGoesTo: z.enum(['WATCH', 'HUMAN_REVIEW']),
  }),
});

export type ThresholdsConfig = z.infer<typeof ThresholdsSchema>;

export function loadThresholds(filePath = join(process.cwd(), 'config', 'thresholds.json')): ThresholdsConfig {
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  return ThresholdsSchema.parse(raw);
}
