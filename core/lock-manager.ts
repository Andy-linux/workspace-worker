import type { ResourceLock } from "../shared/protocol.js";

type Waiter = {
  mode: "shared" | "exclusive";
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type LockState = {
  activeShared: number;
  activeExclusive: boolean;
  queue: Waiter[];
};

/**
 * Engine-wide cross-request resource lock manager (P1-06 + multi-channel Slack concurrency).
 * Guarantees:
 * - Multiple shared readers on the same workspace/file run concurrently across requests.
 * - Exclusive writers/builds/ADB device ops serialize FIFO without starvation.
 * - Multi-key acquisitions always sort keys lexicographically to prevent deadlocks.
 */
export class GlobalResourceLockManager {
  private readonly owners=new Map<string,string>();
  setOwner(key:string,id:string){this.owners.set(key,id);}
  owner(key:string){return this.owners.get(key);}
  private readonly locks = new Map<string, LockState>();

  private getState(key: string): LockState {
    let st = this.locks.get(key);
    if (!st) {
      st = { activeShared: 0, activeExclusive: false, queue: [] };
      this.locks.set(key, st);
    }
    return st;
  }

  private canAcquireImmediately(st: LockState, mode: "shared" | "exclusive"): boolean {
    if (st.queue.length > 0) return false;
    if (mode === "shared") return !st.activeExclusive;
    return !st.activeExclusive && st.activeShared === 0;
  }

  private acquireOne(key: string, mode: "shared" | "exclusive", signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted while acquiring resource lock"));
    }
    const st = this.getState(key);
    if (this.canAcquireImmediately(st, mode)) {
      if (mode === "shared") st.activeShared++;
      else st.activeExclusive = true;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { mode, resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = st.queue.indexOf(waiter);
          if (idx >= 0) st.queue.splice(idx, 1);
          reject(new Error("Aborted while waiting for resource lock"));
          this.pump(key);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      st.queue.push(waiter);
    });
  }

  private releaseOne(key: string, mode: "shared" | "exclusive"): void {
    const st = this.locks.get(key);
    if (!st) return;
    if (mode === "shared") {
      st.activeShared = Math.max(0, st.activeShared - 1);
    } else {
      this.owners.delete(key);
      st.activeExclusive = false;
    }
    this.pump(key);
  }

  private pump(key: string): void {
    const st = this.locks.get(key);
    if (!st) return;

    while (st.queue.length > 0) {
      const head = st.queue[0]!;
      if (head.mode === "shared") {
        if (st.activeExclusive) break;
        st.queue.shift();
        if (head.signal && head.onAbort) head.signal.removeEventListener("abort", head.onAbort);
        st.activeShared++;
        head.resolve();
      } else {
        if (st.activeExclusive || st.activeShared > 0) break;
        st.queue.shift();
        if (head.signal && head.onAbort) head.signal.removeEventListener("abort", head.onAbort);
        st.activeExclusive = true;
        head.resolve();
        break;
      }
    }

    if (!st.activeExclusive && st.activeShared === 0 && st.queue.length === 0) {
      this.locks.delete(key);
    }
  }

  async withLocks<T>(rawLocks: readonly ResourceLock[], signal: AbortSignal | undefined, fn: (release: (pred: (key:string)=>boolean)=>void) => Promise<T>): Promise<T> {
    // Merge duplicate keys (exclusive wins over shared) and sort deterministically to prevent deadlock
    const merged = new Map<string, "shared" | "exclusive">();
    for (const l of rawLocks) {
      const prev = merged.get(l.key);
      if (prev === "exclusive" || l.mode === "exclusive") {
        merged.set(l.key, "exclusive");
      } else {
        merged.set(l.key, "shared");
      }
    }
    const ordered = [...merged.entries()].sort(([a], [b]) => a.localeCompare(b));
    const acquired: Array<[string, "shared" | "exclusive"]> = [];

    try {
      for (const [key, mode] of ordered) {
        await this.acquireOne(key, mode, signal);
        acquired.push([key, mode]);
      }
      return await fn(pred=>{
        for(let i=acquired.length-1;i>=0;i--){
          const [key,mode]=acquired[i]!;
          if(pred(key)){acquired.splice(i,1);this.releaseOne(key,mode);}
        }
      });
    } finally {
      for (let i = acquired.length - 1; i >= 0; i--) {
        const [key, mode] = acquired[i]!;
        this.releaseOne(key, mode);
      }
    }
  }
}
