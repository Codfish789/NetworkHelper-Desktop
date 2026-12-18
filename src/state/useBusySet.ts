import { useCallback, useRef, useState } from "react";

export function useBusySet() {
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(busyKeys);
  busyRef.current = busyKeys;

  const isBusy = useCallback((key: string) => busyKeys.has(key), [busyKeys]);

  const hasBusyPrefix = useCallback(
    (prefix: string) => {
      for (const key of busyKeys) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
    [busyKeys],
  );

  const runBusy = useCallback(async (key: string, fn: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current.has(key)) return false;
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      await fn();
      return true;
    } catch {
      return false;
    } finally {
      setBusyKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  return {
    busyKeys,
    isBusy,
    anyBusy: busyKeys.size > 0,
    hasBusyPrefix,
    runBusy,
  };
}
