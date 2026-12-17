// "Connecting… try 2/5" with a spinner and an X to stop. Used everywhere a saved connection is opened.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, ConnectProgress, errorText } from "../api";
import { Close } from "./Icons";

export interface ConnectingState {
  id: string;
  name: string;
  attempt: number;
  maxAttempts: number;
  lastError: string | null;
}

/**
 * `connect(id, name, run)` runs `run()` (which calls openConnection or reconnect) and tracks its
 * retries. Resolves true on success, false on failure or cancel; `error` holds the failure text.
 */
export function useConnect() {
  const [connecting, setConnecting] = useState<ConnectingState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    const un = listen<ConnectProgress>("connect-progress", (e) => {
      const p = e.payload;
      if (p.id !== current.current || p.done) return;
      setConnecting((s) => (s ? { ...s, attempt: p.attempt, maxAttempts: p.maxAttempts, lastError: p.lastError ?? s.lastError } : s));
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  const connect = useCallback(async (id: string, name: string, run: () => Promise<unknown>) => {
    current.current = id;
    cancelled.current = false;
    setError(null);
    setConnecting({ id, name, attempt: 1, maxAttempts: 5, lastError: null });
    try {
      await run();
      return true;
    } catch (e) {
      if (!cancelled.current) setError(errorText(e));
      return false;
    } finally {
      if (current.current === id) {
        current.current = null;
        setConnecting(null);
      }
    }
  }, []);

  const cancel = useCallback(() => {
    const id = current.current;
    if (!id) return;
    cancelled.current = true;
    api.cancelConnect(id).catch(() => null);
  }, []);

  return { connecting, error, setError, connect, cancel };
}

export function ConnectingBanner({ state, onCancel, style }: { state: ConnectingState; onCancel: () => void; style?: CSSProperties }) {
  const lastError = state.lastError?.split("\n")[0];
  return (
    <div className="banner connecting" role="status" aria-live="polite" style={style}>
      <div className="row" style={{ gap: 10 }}>
        <span className="spinner" aria-hidden />
        <span style={{ flex: 1, minWidth: 0 }}>
          Connecting to <strong>{state.name}</strong>… try {state.attempt}/{state.maxAttempts}
        </span>
        <button type="button" className="btn ghost icon-btn" style={{ height: 22, width: 22 }} aria-label="Stop connecting" title="Stop connecting" onClick={onCancel}>
          <Close size={12} />
        </button>
      </div>
      {lastError && state.attempt > 1 && <div className="connecting-error ellipsis" title={state.lastError ?? ""}>Last try failed: {lastError}</div>}
    </div>
  );
}
