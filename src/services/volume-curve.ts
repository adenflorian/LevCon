/** Exponential dial response: fine adjustment near silence, larger steps at high volume. */
export function curvedVolumeDelta(volume: number, delta: number, curve: string | undefined): number {
  if (curve !== 'logarithmic' || delta === 0) return delta;
  const current = Math.max(0, Math.min(100, volume));
  const position = Math.log1p(current) / Math.log(101);
  const target = Math.round(Math.expm1(Math.max(0, Math.min(1, position + delta / 100)) * Math.log(101)));
  // Windows volumes are integer percentages here; every nonzero turn must move at least 1%.
  return (delta > 0 ? Math.min(100, Math.max(current + 1, target)) : Math.max(0, Math.min(current - 1, target))) - current;
}
import type { MixerGlobalSettings, MixerSession } from '../types/mixer';

export function protectedVolumeBounds(stepSize: number, min: number, max: number): { min: number; max: number } {
  // The floor is the lowest audible volume (1%), not the first step, so dials can still go very quiet.
  const lowestAudible = Math.max(1, min);
  const lastStep = Math.floor(max / stepSize) * stepSize;
  return lowestAudible <= lastStep ? { min: lowestAudible, max: lastStep } : { min: lowestAudible, max };
}

export function stepProtectedVolume(
  volume: number, stepSize: number, ticks: number, curve: string, min: number, max: number,
): number {
  const bounds = protectedVolumeBounds(stepSize, min, max);
  const direction = Math.sign(ticks);
  for (let tick = 0; tick < Math.abs(ticks); tick++) {
    const isBelowFirstStep = direction > 0 && volume < stepSize;
    const target = volume + curvedVolumeDelta(volume, direction * stepSize, curve);
    // The 1% floor sits off the step grid, so the first turn up lands on the first step.
    const rounded = isBelowFirstStep ? stepSize : Math.round(target / stepSize) * stepSize;
    const nextStep = direction > 0
      ? Math.max(rounded, (Math.floor(volume / stepSize) + 1) * stepSize)
      : Math.min(rounded, (Math.ceil(volume / stepSize) - 1) * stepSize);
    const next = Math.max(bounds.min, Math.min(bounds.max, nextStep));
    if ((next - volume) * direction <= 0) break;
    volume = next;
  }
  return volume;
}

export function resolveVolumeCurve(
  session: MixerSession,
  rules: NonNullable<MixerGlobalSettings["volumeCurves"]>,
  fallback: "linear" | "logarithmic",
): "linear" | "logarithmic" {
  for (const rule of rules) {
    if (typeof rule?.matcher !== "string" || (rule.curve !== "linear" && rule.curve !== "logarithmic")) continue;
    const matcher = rule.matcher.trim().toLowerCase();
    if (matcher && [session.displayName, session.processName].some(name => name.toLowerCase().includes(matcher))) {
      return rule.curve;
    }
  }
  return fallback;
}
