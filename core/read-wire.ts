import type { GwwStepResult } from "../shared/protocol.js";
import { TextSource, sliceText, sliceMany, grepText, assertWireBudget, wireBytes, WireBudgetError, type SliceOptions, type ReadManyInput, type GrepOptions, type WireBudget } from "./text-slicer.js";

export const MAX_WIRE_BYTES = 10_000;
export type ReadPlan = (budget: WireBudget<unknown>) => unknown;
const readPlans = new WeakMap<GwwStepResult, ReadPlan>();

export function attachReadPlan(step: GwwStepResult, plan: ReadPlan, maxWireBytes=MAX_WIRE_BYTES): GwwStepResult {
  // Standalone executor/GitHub compatibility; Slack re-packs the captured snapshot
  // using the complete outgoing response skeleton before persisting the Outbox.
  step.spillable = false;
  step.output = plan({maxWireBytes, serialize: v => JSON.stringify(v)});
  readPlans.set(step, plan);
  return step;
}
export function getReadPlan(step: GwwStepResult): ReadPlan | undefined { return readPlans.get(step); }

export function textReadPlan(source: TextSource, options: SliceOptions, extra: Record<string,unknown> = {}): ReadPlan {
  return budget => {
    const wrap = (p: ReturnType<typeof sliceText>) => ({
      ...extra, ...p, line_index_base: 1, offset_line: p.returned_start_line,
      returned_lines: p.returned_start_line === null ? 0 : p.returned_end_line! - p.returned_start_line + 1,
    });
    return wrap(sliceText(source, options, {maxWireBytes: budget.maxWireBytes, serialize: p => budget.serialize(wrap(p))}));
  };
}

export function manyReadPlan(inputs: ReadManyInput[], errors: Record<string,unknown>[] = [], metadata: ReadonlyMap<string,Record<string,unknown>> = new Map()): ReadPlan {
  return budget => {
    const wrap = (v: ReturnType<typeof sliceMany>) => ({files:[...v.files.map(f=>f.status==="ok"?{...f,...metadata.get(f.path)}:f), ...errors]});
    return wrap(sliceMany(inputs, {maxWireBytes:budget.maxWireBytes, serialize:v=>budget.serialize(wrap(v))}));
  };
}
export function blobGrepPlan(source: TextSource, options: GrepOptions, extra: Record<string,unknown>): ReadPlan {
  return budget => {
    const wrap = (v: ReturnType<typeof grepText>) => ({...extra,...v});
    return wrap(grepText(source, options, {maxWireBytes:budget.maxWireBytes, serialize:v=>budget.serialize(wrap(v))}));
  };
}

// Search results are coordinates and bounded previews, not a lossless file dump.
// A result that cannot include its next match is an explicit budget error.
export function searchReadPlan(meta: Record<string,unknown>, key:"hits"|"matches", rows: Record<string,unknown>[], more:boolean, maxCount=rows.length): ReadPlan {
  return budget => {
    const make = (n:number) => ({...meta,[key]:rows.slice(0,n),count:n,
      truncated:more||n<rows.length,has_more:more||n<rows.length,
      next_path:n<rows.length?rows[n]?.file:null,next_line:n<rows.length?rows[n]?.line:null});
    let n=0;
    assertWireBudget(budget, make(0));
    while(n<Math.min(rows.length,maxCount) && wireBytes(budget,make(n+1))<=budget.maxWireBytes)n++;
    if(rows.length && n===0)throw new WireBudgetError("Search response has no space for one match");
    const result=make(n);
    assertWireBudget(budget,result);
    return result;
  };
}
