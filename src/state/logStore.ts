import { useSyncExternalStore } from "react";
import type { LogEntry } from "../types/api";

const MAX_CORE_LOG_ENTRIES = 1000;
const EMPTY_LOGS: LogEntry[] = [];

export interface CoreLogStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => LogEntry[];
  getLastSeq: () => number;
  setEntries: (entries: LogEntry[]) => void;
  mergeIncremental: (entries: LogEntry[]) => void;
  appendEntry: (entry: LogEntry, resetBefore?: boolean) => void;
  clear: () => void;
}

/**
 * Lightweight external store for streaming Core `log.entry` SSE lines.
 * Subscribing via `useCoreLogEntries` isolates high-frequency log renders to `LogsTab`
 * instead of re-rendering the entire application tree.
 */
export function createCoreLogStore(initial: LogEntry[] = EMPTY_LOGS): CoreLogStore {
  let entries: LogEntry[] = initial.length > 0 ? [...initial] : EMPTY_LOGS;
  let lastSeq = entries.length > 0 ? (entries[entries.length - 1]?.seq ?? 0) : 0;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return entries;
    },
    getLastSeq() {
      return lastSeq;
    },
    setEntries(nextRaw) {
      const next = [...nextRaw].sort((a, b) => a.seq - b.seq).slice(-MAX_CORE_LOG_ENTRIES);
      entries = next.length > 0 ? next : EMPTY_LOGS;
      lastSeq = entries.length > 0 ? (entries[entries.length - 1]?.seq ?? 0) : 0;
      emit();
    },
    mergeIncremental(incoming) {
      if (incoming.length === 0) return;
      const bySeq = new Map<number, LogEntry>();
      for (const item of entries) bySeq.set(item.seq, item);
      for (const item of incoming) bySeq.set(item.seq, item);
      const merged = Array.from(bySeq.values())
        .sort((a, b) => a.seq - b.seq)
        .slice(-MAX_CORE_LOG_ENTRIES);
      entries = merged.length > 0 ? merged : EMPTY_LOGS;
      lastSeq = entries.length > 0 ? (entries[entries.length - 1]?.seq ?? 0) : 0;
      emit();
    },
    appendEntry(entry, resetBefore = false) {
      const base = resetBefore ? EMPTY_LOGS : entries;
      if (typeof entry.seq === "number" && base.some((item) => item.seq === entry.seq)) {
        return;
      }
      entries = [...base.slice(-(MAX_CORE_LOG_ENTRIES - 1)), entry];
      if (typeof entry.seq === "number" && (resetBefore || entry.seq > lastSeq)) {
        lastSeq = entry.seq;
      }
      emit();
    },
    clear() {
      if (entries.length === 0 && lastSeq === 0) return;
      entries = EMPTY_LOGS;
      lastSeq = 0;
      emit();
    },
  };
}

const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_LOGS;

export function useCoreLogEntries(store?: CoreLogStore | null): LogEntry[] {
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : emptySnapshot,
    emptySnapshot,
  );
}
