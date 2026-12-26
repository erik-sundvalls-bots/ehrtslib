/**
 * Opt-in finite clinical UCUM linear conversion table for SMT-LIB2 encoding.
 *
 * Disabled by default (unit strings stay uninterpreted and flagged with
 * `ucum-uninterpreted` in the assumptions manifest). Callers can enable
 * `enableFiniteUcumEquivalence` when checking cross-unit comparability.
 */

export interface UnitLinearFactor {
  dimension: string;
  /** Factor to multiply magnitude by to convert into the dimension's canonical unit. */
  scale: number;
  /** Additive offset after scaling (e.g. Celsius ↔ Kelvin). */
  offset?: number;
}

export const FINITE_UCUM_TABLE: Readonly<Record<string, UnitLinearFactor>> = {
  // Pressure (canonical: Pa)
  Pa: { dimension: "pressure", scale: 1 },
  kPa: { dimension: "pressure", scale: 1000 },
  "mm[Hg]": { dimension: "pressure", scale: 133.322387415 },
  // Length (canonical: m)
  m: { dimension: "length", scale: 1 },
  cm: { dimension: "length", scale: 0.01 },
  mm: { dimension: "length", scale: 0.001 },
  "[in_i]": { dimension: "length", scale: 0.0254 },
  // Mass (canonical: kg)
  kg: { dimension: "mass", scale: 1 },
  g: { dimension: "mass", scale: 0.001 },
  mg: { dimension: "mass", scale: 0.000001 },
  "[lb_av]": { dimension: "mass", scale: 0.45359237 },
  // Time (canonical: s)
  s: { dimension: "time", scale: 1 },
  min: { dimension: "time", scale: 60 },
  h: { dimension: "time", scale: 3600 },
  d: { dimension: "time", scale: 86400 },
  // Temperature (canonical: K)
  K: { dimension: "temperature", scale: 1, offset: 0 },
  Cel: { dimension: "temperature", scale: 1, offset: 273.15 },
  // Volume (canonical: L)
  L: { dimension: "volume", scale: 1 },
  mL: { dimension: "volume", scale: 0.001 },
  dL: { dimension: "volume", scale: 0.1 },
};

export function areUnitsComparable(unitA: string, unitB: string): boolean {
  const a = FINITE_UCUM_TABLE[unitA];
  const b = FINITE_UCUM_TABLE[unitB];
  return Boolean(a && b && a.dimension === b.dimension);
}
