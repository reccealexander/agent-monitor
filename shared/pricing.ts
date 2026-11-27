/**
 * Model metadata used ONLY to label defaults and estimates. Values are the
 * public list prices / context windows as of 2026-11; everything derived from
 * this table is tagged `estimated` or `inferred`, never `measured`.
 */
export interface ModelInfo {
  contextWindow: number;
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write ≈ 1.25× input. */
  cacheWrite: number;
}

const M = (contextWindow: number, input: number, output: number, cacheRead?: number): ModelInfo => ({
  contextWindow, input, output, cacheRead: cacheRead ?? input * 0.1, cacheWrite: input * 1.25,
});

// Ordered: first prefix match wins.
const TABLE: [string, ModelInfo][] = [
  ['claude-fable-5-2', M(1_000_000, 8, 40, 0.2)],
  ['claude-mythos-5-2', M(1_000_000, 8, 40, 0.2)],
  ['claude-fable-5', M(1_000_000, 10, 50)],
  ['claude-mythos-5', M(1_000_000, 10, 50)],
  ['claude-opus-5-5', M(1_000_000, 4, 20, 0.2)],
  ['claude-opus-5', M(1_000_000, 5, 25)],
  ['claude-opus-4-8', M(1_000_000, 5, 25)],
  ['claude-opus-4-7', M(1_000_000, 5, 25)],
  ['claude-opus-4-6', M(1_000_000, 5, 25)],
  ['claude-sonnet-5-5', M(1_000_000, 2, 10, 0.1)],
  ['claude-sonnet-5', M(1_000_000, 2, 10)],
  ['claude-sonnet-4-6', M(1_000_000, 3, 15)],
  ['claude-haiku-5-5', M(1_000_000, 0.1, 0.5)],
  ['claude-haiku-4-5', M(200_000, 1, 5)],
  ['claude-sonnet-4', M(200_000, 3, 15)],
  ['claude-opus-4', M(200_000, 15, 75)],
];

export function modelInfo(model: string | null | undefined): ModelInfo | null {
  if (!model) return null;
  const m = model.toLowerCase().replace(/\[1m\]$/, '');
  for (const [prefix, info] of TABLE) if (m.startsWith(prefix)) return info;
  return null;
}

export function estimateCostUsd(
  model: string | null | undefined,
  t: { input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null },
): number | null {
  const info = modelInfo(model);
  if (!info) return null;
  return (
    ((t.input ?? 0) * info.input + (t.output ?? 0) * info.output + (t.cacheRead ?? 0) * info.cacheRead +
      (t.cacheWrite ?? 0) * info.cacheWrite) / 1_000_000
  );
}
