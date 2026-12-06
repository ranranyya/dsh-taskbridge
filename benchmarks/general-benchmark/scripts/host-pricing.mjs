/**
 * Shared Host-Side USD API Billing Calculator (Commander + Auxiliary Host Subagents only; excludes DSH Worker).
 *
 * Uses official standard paid-tier per-1M-token rates from config/pricing.json
 * (verify live via web search before publishing final release scorecards per RUNBOOK.md).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PRICING_PATH = resolve(SCRIPT_DIR, '..', 'config', 'pricing.json');

export function loadPricingConfig(pricingPath = DEFAULT_PRICING_PATH) {
  const fullPath = resolve(pricingPath || DEFAULT_PRICING_PATH);
  if (!existsSync(fullPath)) {
    return { pricingUpdatedAt: null, modelRates: {}, regressionThresholds: {} };
  }
  return JSON.parse(readFileSync(fullPath, 'utf8').replace(/^\uFEFF/u, ''));
}

export function normalizeModelKey(rawModel) {
  return String(rawModel ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, '')
    .replace(/-(xhigh|high|medium|low|minimal|max)$/i, '')
    .replace(/-tiered$/i, '')
    .trim();
}

export function resolveModelRate(rawModel, pricingConfig) {
  const rates = pricingConfig?.modelRates ?? {};
  const rawLower = String(rawModel ?? '').trim().toLowerCase();
  const norm = normalizeModelKey(rawModel);
  if (!rawLower) return null;

  if (rates[norm]) return { key: norm, ...rates[norm] };
  if (rates[rawLower]) return { key: rawLower, ...rates[rawLower] };

  // Longest matching key prefix/substring (e.g. "gemini-4-hydrogen-tiered-high" -> "gemini-4-hydrogen")
  const keys = Object.keys(rates).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const kl = key.toLowerCase();
    if (norm === kl || norm.startsWith(`${kl}-`) || norm.startsWith(`${kl}_`) || rawLower.includes(kl)) {
      return { key, ...rates[key] };
    }
  }
  return null;
}

export function computeTokensUsd(tokens, rate) {
  if (!tokens || !rate) return null;
  const uncachedInput = Number(tokens.uncachedInput) || 0;
  const cacheRead = Number(tokens.cacheRead) || 0;
  const output = Number(tokens.output) || 0;
  return (
    uncachedInput * Number(rate.uncachedInput)
    + cacheRead * Number(rate.cacheRead)
    + output * Number(rate.output)
  ) / 1e6;
}

function calcSideUsd(breakdown, fallbackTokens, fallbackModel, pricingConfig, usedRates, missingModels) {
  if (Array.isArray(breakdown) && breakdown.length > 0) {
    let total = 0;
    let anyMissing = false;
    for (const entry of breakdown) {
      const rate = resolveModelRate(entry?.model, pricingConfig);
      if (!rate) {
        if (entry?.model) missingModels.add(String(entry.model));
        anyMissing = true;
        continue;
      }
      usedRates.set(rate.key, rate);
      total += computeTokensUsd(entry.tokens, rate) ?? 0;
    }
    return anyMissing ? null : total;
  }

  const u = Number(fallbackTokens?.uncachedInput) || 0;
  const c = Number(fallbackTokens?.cacheRead) || 0;
  const o = Number(fallbackTokens?.output) || 0;
  if (u === 0 && c === 0 && o === 0) return 0;

  const rate = resolveModelRate(fallbackModel, pricingConfig);
  if (!rate) {
    if (fallbackModel) missingModels.add(String(fallbackModel));
    return null;
  }
  usedRates.set(rate.key, rate);
  return computeTokensUsd(fallbackTokens, rate);
}

/**
 * Compute Host-only USD bill (commander + auxiliary subagents; excludes DSH worker)
 * from a scored benchmark JSON record.
 */
export function computeRecordHostBill(rec, pricingConfig) {
  const tu = rec?.tokenUsage ?? rec?.economics ?? {};
  const workflowComplete = tu.workflowCoverage?.complete !== false;
  const usedRates = new Map();
  const missingModels = new Set();

  const cmdFallbackModel = rec?.models?.commander?.[0] ?? null;
  const auxFallbackModel = rec?.models?.auxiliary?.[0] ?? null;

  const commanderUsd = calcSideUsd(
    tu.commanderModelBreakdown,
    tu.commanderTokens,
    cmdFallbackModel,
    pricingConfig,
    usedRates,
    missingModels,
  );

  const auxiliaryUsd = workflowComplete
    ? calcSideUsd(
      tu.auxiliaryModelBreakdown,
      tu.auxiliaryTokens,
      auxFallbackModel,
      pricingConfig,
      usedRates,
      missingModels,
    )
    : null;

  const hostUsd = Number.isFinite(commanderUsd) && Number.isFinite(auxiliaryUsd)
    ? commanderUsd + auxiliaryUsd
    : null;

  return {
    commanderUsd,
    auxiliaryUsd,
    hostUsd,
    usedRates,
    missingModels: [...missingModels],
  };
}

export function fmtUsd(val, decimals = 2) {
  if (!Number.isFinite(val)) return 'N/A';
  const sign = val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toFixed(decimals)}`;
}

export function fmtUsdSavings(savedUsd, decimals = 2) {
  if (!Number.isFinite(savedUsd)) return 'N/A';
  if (Math.abs(savedUsd) < 1e-9) return `$${(0).toFixed(decimals)}`;
  const sign = savedUsd > 0 ? '+' : '-';
  return `${sign}$${Math.abs(savedUsd).toFixed(decimals)}`;
}

export function billSavingsPct(currentUsd, baselineUsd) {
  if (!Number.isFinite(currentUsd) || !Number.isFinite(baselineUsd) || baselineUsd <= 0) return null;
  return Number((((baselineUsd - currentUsd) / baselineUsd) * 100).toFixed(2));
}
