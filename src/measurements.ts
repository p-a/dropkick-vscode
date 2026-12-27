import { analysis } from "./symbolIndex";
import type { TraceStep } from "./machineState";
export type Measurements = {
  points: Record<number, [number, number, number, number, number]>;
  min: number;
  max: number;
  average: number;
  delta: { bytes: number; cycles: number };
  regressions: ("cycles" | "bytes")[];
};
export function measure(
  measure: TraceStep[],
  samples: number[] = [],
  bytes = 0,
  baseline?: { cycles: number; bytes: number },
  tolerance = 0,
) {
  return analysis().analysis({
    op: "execution",
    input: { measure, samples, bytes, baseline, tolerance },
  }) as Measurements;
}
