import type { AtspiRefEntry, AtspiRefTarget } from "./atspi.ts";

interface WindowUiRefBucket {
  snapshotId: number;
  keyToRef: Map<string, string>;
  pathToRef: Map<string, string>;
  refs: Set<string>;
}

const MAX_WINDOW_UI_KEY_CACHE = 4096;

export class WindowUiRefRegistry {
  private nextUiRefNum = 1;
  private readonly uiRefs = new Map<string, AtspiRefEntry>();
  private readonly uiBucketsByWinId = new Map<string, WindowUiRefBucket>();

  private ensureUiBucket(winId: string): WindowUiRefBucket {
    let bucket = this.uiBucketsByWinId.get(winId);
    if (!bucket) {
      bucket = {
        snapshotId: 0,
        keyToRef: new Map(),
        pathToRef: new Map(),
        refs: new Set(),
      };
      this.uiBucketsByWinId.set(winId, bucket);
    }
    return bucket;
  }

  allocateUiRef(winId: string, nodeKey: string): string {
    const bucket = this.ensureUiBucket(winId);
    const existing = bucket.keyToRef.get(nodeKey);
    if (existing) return existing;
    const ref = `@u${this.nextUiRefNum++}`;
    bucket.keyToRef.set(nodeKey, ref);
    bucket.refs.add(ref);
    return ref;
  }

  storeWindowSnapshotRefs(
    winId: string,
    stableId: string,
    refTargets: Map<string, AtspiRefTarget>,
  ): number {
    const bucket = this.ensureUiBucket(winId);
    bucket.snapshotId += 1;

    // Bound per-window ref cache growth on long-lived apps with churning dynamic widgets.
    if (bucket.keyToRef.size > MAX_WINDOW_UI_KEY_CACHE) {
      const liveRefs = new Set(refTargets.keys());
      for (const [key, ref] of [...bucket.keyToRef.entries()]) {
        if (!liveRefs.has(ref)) {
          bucket.keyToRef.delete(key);
          bucket.refs.delete(ref);
          this.uiRefs.delete(ref);
        }
      }
      for (const [pKey, ref] of [...bucket.pathToRef.entries()]) {
        if (!liveRefs.has(ref)) {
          bucket.pathToRef.delete(pKey);
        }
      }
    }

    for (const [ref, target] of refTargets.entries()) {
      const pathKey = `${target.busName}|${target.path}`;
      const prevAtPath = bucket.pathToRef.get(pathKey);
      if (prevAtPath && prevAtPath !== ref) {
        // A virtualized row/cell recycled the same D-Bus path for a different item:
        // evict the older @uN ref immediately so callers holding it receive STALE_REF.
        const prevEntry = this.uiRefs.get(prevAtPath);
        if (prevEntry) {
          bucket.keyToRef.delete(prevEntry.nodeKey);
        }
        bucket.refs.delete(prevAtPath);
        this.uiRefs.delete(prevAtPath);
      }

      bucket.pathToRef.set(pathKey, ref);
      bucket.keyToRef.set(target.nodeKey, ref);
      bucket.refs.add(ref);
      this.uiRefs.set(ref, {
        ...target,
        ref,
        winId,
        stableId,
      });
    }
    return bucket.snapshotId;
  }

  clearWindowUiRefs(winId: string): void {
    const bucket = this.uiBucketsByWinId.get(winId);
    if (!bucket) return;
    for (const ref of bucket.refs) {
      this.uiRefs.delete(ref);
    }
    this.uiBucketsByWinId.delete(winId);
  }

  getEntry(ref: string): AtspiRefEntry | undefined {
    return this.uiRefs.get(ref);
  }
}
