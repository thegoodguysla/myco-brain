/**
 * Which sensitivity a new fact gets when the writer does not say.
 *
 * A client-scoped binding reads `normal` facts only, and that is the point of
 * it: margins, prices and private matters stay with the owner. So the owner's
 * own writes must not default everything to `internal`, or a client's agent
 * starts blind to ordinary facts about its own client (stranger test 1.3,
 * finding 20). The rule, applied per fact by `write` and the harvester:
 *
 *   internal  money: domain `revenue`, assertion type `price`, fact type
 *             `pricing_outcome`; private matters: domain `personal`; and
 *             anything the writer or the extraction model flags as sensitive
 *   normal    everything else
 *
 * A binding capped at `normal` cannot write `internal` at all, so its writes
 * are always `normal`. An explicit `--sensitivity` always wins. Existing facts
 * keep the sensitivity they were written with.
 */
export type Sensitivity = "normal" | "internal";

export const INTERNAL_DOMAINS: readonly string[] = ["revenue", "personal"];
export const INTERNAL_ASSERTION_TYPES: readonly string[] = ["price", "pricing"];
export const INTERNAL_FACT_TYPES: readonly string[] = ["pricing_outcome"];

export interface SensitivityInput {
  domain?: string | null;
  assertionType?: string | null;
  factType?: string | null;
  /** The writer or the extraction model marked this fact sensitive. */
  flagged?: boolean;
  /** The binding's write cap; `normal` forces `normal`. Unset: `internal`. */
  cap?: Sensitivity;
}

export function chooseSensitivity(f: SensitivityInput): Sensitivity {
  if (f.cap === "normal") return "normal";
  if (f.flagged) return "internal";
  if (f.domain && INTERNAL_DOMAINS.includes(f.domain)) return "internal";
  if (f.assertionType && INTERNAL_ASSERTION_TYPES.includes(f.assertionType)) return "internal";
  if (f.factType && INTERNAL_FACT_TYPES.includes(f.factType)) return "internal";
  return "normal";
}
