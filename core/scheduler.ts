import type { GwwStep, GwwStepResult, ResourceLock } from "../shared/protocol.js";
import { getStepLockPlan } from "../shared/protocol.js";
import type { GlobalResourceLockManager } from "./lock-manager.js";

function locksConflict(a: readonly ResourceLock[], b: readonly ResourceLock[]): boolean {
  for (const la of a) {
    for (const lb of b) {
      if (la.key === lb.key && (la.mode === "exclusive" || lb.mode === "exclusive")) {
        return true;
      }
    }
  }
  return false;
}

export async function runStepsWithConflictScheduler(opts: {
  steps: readonly GwwStep[];
  parallel: boolean;
  maxParallel: number;
  stopOnError: boolean;
  signal: AbortSignal;
  globalLocks?: GlobalResourceLockManager;
  planLocks?: (step: GwwStep) => ResourceLock[];
  executeStep: (step: GwwStep,releaseSnapshot?:()=>void) => Promise<GwwStepResult>;
  prepareStep?: (step:GwwStep)=>Promise<void>;
  untilJobDone?: (jobId:string,release:()=>void)=>void;
  onStepComplete?: (result: GwwStepResult) => void;
  onStepTiming?: (step: GwwStep, lockWaitMs: number, result: GwwStepResult) => void;
}): Promise<GwwStepResult[]> {
  const { steps, parallel, maxParallel, stopOnError, signal, globalLocks, onStepComplete, onStepTiming } = opts;
  const executeStep = async(step: GwwStep): Promise<GwwStepResult> => {
    const fail=(error:string):GwwStepResult=>({id:step.id,workspace:step.workspace,op:step.op,status:signal.aborted?"cancelled":"failed",duration_ms:0,error});
    try{await opts.prepareStep?.(step);}catch(err){return fail((err as Error).message);}
    const timeout=step.params.lock_timeout_ms;
    if(timeout!==undefined&&(typeof timeout!=="number"||!Number.isInteger(timeout)||timeout<1||timeout>600000))return fail("INVALID_ARGUMENT: lock_timeout_ms must be within [1,600000]");
    const mutex=step.params.mutex;
    if(mutex!==undefined&&(typeof mutex!=="string"||!(/^[a-zA-Z0-9_.:-]{1,120}$/.test(mutex))))return fail("INVALID_ARGUMENT: invalid mutex");
    const locks = (opts.planLocks ?? getStepLockPlan)(step);
    if (!globalLocks || !locks.length) {
      const r = await opts.executeStep(step);
      onStepTiming?.(step, 0, r);
      return r;
    }
    const gate=new AbortController();
    const t=typeof timeout==="number"?setTimeout(()=>gate.abort(),timeout):undefined;
    const lockReqAt=Date.now();
    let lockWaitMs=0;
    let executing=false;
    let yieldPromotion!:(result:GwwStepResult)=>void;
    const promotion=new Promise<GwwStepResult>(resolve=>{yieldPromotion=resolve;});
    const enter=globalLocks.withLocks(locks,AbortSignal.any([signal,gate.signal]),async release=>{
      executing=true;if(t)clearTimeout(t);
      lockWaitMs=Math.max(0,Date.now()-lockReqAt);
      const r=await opts.executeStep(step,()=>release(k=>k.startsWith("fs_Snap:")));
      onStepTiming?.(step, lockWaitMs, r);
      if(r.status==="promoted"&&r.job_id&&opts.untilJobDone&&locks.some(k=>k.key.startsWith("mutex:"))){
        release(k=>!k.startsWith("mutex:"));
        for(const lock of locks.filter(k=>k.key.startsWith("mutex:")))globalLocks.setOwner(lock.key,r.job_id);
        yieldPromotion(r);
        await new Promise<void>(done=>opts.untilJobDone!(r.job_id!,done));
      }
      return r;
    });
    // Request returns promotion immediately; only the named mutex lease lives with the job.
    try{
      if(mutex!==undefined && opts.untilJobDone) return await Promise.race([enter,promotion]);
      return await enter;
    }catch(err){
      if(!executing&&gate.signal.aborted){
        const busy={...fail("LOCK_BUSY"),error_detail:{code:"LOCK_BUSY",owner_job_id:locks.map(k=>globalLocks.owner(k.key)).find(Boolean)}};
        onStepTiming?.(step, Math.max(0, Date.now()-lockReqAt), busy);
        return busy;
      }
      return fail((err as Error).message);
    }finally{if(t)clearTimeout(t);}
  };
  const results: Array<GwwStepResult | undefined> = new Array(steps.length);

  if (!parallel || steps.length <= 1 || maxParallel <= 1) {
    let halted = false;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (signal.aborted) {
        const cancelled: GwwStepResult = {
          id: step.id,
          op: step.op,
          workspace: step.workspace,
          status: "cancelled",
          duration_ms: 0,
          error: "Cancelled by operator kill/stop",
        };
        results[i] = cancelled;
        onStepComplete?.(cancelled);
        continue;
      }
      if (halted) {
        const skipped: GwwStepResult = {
          id: step.id,
          op: step.op,
          workspace: step.workspace,
          status: "skipped",
          duration_ms: 0,
          error: "Skipped because stop_on_error triggered on an earlier step",
        };
        results[i] = skipped;
        onStepComplete?.(skipped);
        continue;
      }
      const res = await executeStep(step);
      results[i] = res;
      onStepComplete?.(res);
      // Distinguish background `promoted` from final `succeeded`: when stop_on_error is true, halt unless succeeded
      if (stopOnError && res.status !== "succeeded") {
        halted = true;
      }
    }
    return results as GwwStepResult[];
  }

  // Build deterministic conflict DAG preserving declared order for conflicting locks (P1-06)
  const lockPlans = steps.map((s) => (opts.planLocks ?? getStepLockPlan)(s));
  const deps: Array<Set<number>> = steps.map(() => new Set<number>());
  for (let i = 0; i < steps.length; i++) {
    for (let j = i + 1; j < steps.length; j++) {
      if (locksConflict(lockPlans[i]!, lockPlans[j]!)) {
        deps[j]!.add(i);
      }
    }
  }

  const started = new Set<number>();
  const finished = new Set<number>();
  let active = 0;
  let halted = false;

  await new Promise<void>((resolve) => {
    const tick = () => {
      if (finished.size === steps.length) {
        resolve();
        return;
      }

      for (let i = 0; i < steps.length; i++) {
        if (started.has(i) || finished.has(i)) continue;
        // Wait until all conflicting earlier steps have completed
        let ready = true;
        for (const dep of deps[i]!) {
          if (!finished.has(dep)) {
            ready = false;
            break;
          }
        }
        if (!ready) continue;

        const step = steps[i]!;
        if (signal.aborted || halted) {
          started.add(i);
          finished.add(i);
          const res: GwwStepResult = {
            id: step.id,
            op: step.op,
            workspace: step.workspace,
            status: signal.aborted ? "cancelled" : "skipped",
            duration_ms: 0,
            error: signal.aborted
              ? "Cancelled by operator kill/stop"
              : "Skipped because stop_on_error triggered on an earlier step",
          };
          results[i] = res;
          onStepComplete?.(res);
          continue;
        }

        if (active >= maxParallel) break;

        started.add(i);
        active++;
        void executeStep(step)
          .then((res) => {
            results[i] = res;
            onStepComplete?.(res);
            if (stopOnError && res.status !== "succeeded") {
              halted = true;
            }
          })
          .catch((err) => {
            const res: GwwStepResult = {
              id: step.id,
              op: step.op,
              workspace: step.workspace,
              status: "failed",
              duration_ms: 0,
              error: err instanceof Error ? err.message : String(err),
            };
            results[i] = res;
            onStepComplete?.(res);
            if (stopOnError) halted = true;
          })
          .finally(() => {
            active--;
            finished.add(i);
            tick();
          });
      }

      if (finished.size === steps.length) {
        resolve();
      }
    };

    tick();
  });

  return results as GwwStepResult[];
}
