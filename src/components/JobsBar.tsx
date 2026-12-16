import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, formatBytes, JobInfo } from "../api";
import { Check, Close } from "./Icons";

const fmt = (n: number) => n.toLocaleString("en-US");

/** 0–1, or null when the total isn't known. */
function fraction(job: JobInfo): number | null {
  if (job.state !== "running") return 1;
  if (job.kind === "export") return job.totalDocs > 0 ? Math.min(1, job.doneDocs / job.totalDocs) : null;
  return job.totalBytes > 0 ? Math.min(1, job.doneBytes / job.totalBytes) : null;
}

function detail(job: JobInfo): string {
  if (job.kind === "export") {
    const of = job.totalDocs > 0 ? ` of ${fmt(job.totalDocs)}` : "";
    return `${fmt(job.doneDocs)}${of} documents`;
  }
  const size = job.totalBytes > 0 ? ` · ${formatBytes(job.doneBytes)} of ${formatBytes(job.totalBytes)}` : "";
  return `${fmt(job.doneDocs)} documents${size}`;
}

/**
 * Background exports and imports, as a strip under the main toolbar.
 * The wizard window starts a job and closes; progress arrives here as "job-progress" events.
 */
export function JobsBar({ onImportFinished }: { onImportFinished: (connId: string) => void }) {
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef<Record<string, JobInfo["state"]>>({});
  const finished = useRef(onImportFinished);
  finished.current = onImportFinished;

  useEffect(() => {
    const upsert = (job: JobInfo) => {
      const before = seen.current[job.id];
      seen.current[job.id] = job.state;
      if (job.kind === "import" && before === "running" && job.state !== "running") finished.current(job.connId);
      setJobs((list) => {
        const i = list.findIndex((j) => j.id === job.id);
        if (i < 0) return [...list, job];
        // Events can arrive out of order; never go back from a final state.
        if (list[i].state !== "running" && job.state === "running") return list;
        const next = [...list];
        next[i] = job;
        return next;
      });
    };
    api.listJobs().then((list) => list.forEach(upsert), () => undefined);
    const un = listen<JobInfo>("job-progress", (e) => upsert(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, []);

  if (jobs.length === 0) return null;

  async function dismiss(id: string) {
    setJobs((list) => list.filter((j) => j.id !== id));
    await api.dismissJob(id).catch(() => undefined);
  }

  return (
    <div className="jobs-bar" role="region" aria-label="Exports and imports">
      {error && (
        <div className="banner error row selectable" style={{ padding: "4px 10px" }}>
          {error}
          <span className="spacer" />
          <button className="btn ghost icon-btn" style={{ height: 20, width: 20 }} aria-label="Dismiss" onClick={() => setError(null)}>
            <Close size={11} />
          </button>
        </div>
      )}
      {jobs.map((job) => {
        const f = fraction(job);
        const pct = f === null ? null : Math.round(f * 100);
        return (
          <div key={job.id} className={`job ${job.state}`} role="status" aria-live="polite">
            <div className="row" style={{ gap: 10, minWidth: 0 }}>
              {job.state === "done" && <span className="job-icon ok"><Check size={12} /></span>}
              <strong className="ellipsis" style={{ flexShrink: 0, maxWidth: "40%" }}>{job.title}</strong>
              {job.state === "running" ? (
                <>
                  <div
                    className={`progress ${pct === null ? "indeterminate" : ""}`}
                    role="progressbar"
                    aria-label={job.title}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct ?? undefined}
                  >
                    <div style={{ width: pct === null ? undefined : `${pct}%` }} />
                  </div>
                  <span className="job-text">
                    {pct !== null && <strong>{pct}% </strong>}
                    {detail(job)}
                    {job.current && <span className="muted mono"> · {job.current}</span>}
                  </span>
                  <button className="btn" onClick={() => api.cancelJob(job.id).catch((e) => setError(errorText(e)))}>
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <span className="job-text selectable" style={{ flex: 1 }}>
                    {job.message}
                    {job.warnings.length > 0 && (
                      <details className="job-warnings">
                        <summary>{job.warnings.length === 1 ? "1 warning" : `${job.warnings.length} warnings`}</summary>
                        <ul>
                          {job.warnings.map((w, i) => (
                            <li key={i}>{w}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </span>
                  {job.state === "done" && job.path && (
                    <button className="btn" onClick={() => api.revealPath(job.path!).catch((e) => setError(errorText(e)))}>
                      Show in Finder
                    </button>
                  )}
                  <button className="btn ghost icon-btn" style={{ height: 22, width: 22 }} aria-label={`Dismiss ${job.title}`} onClick={() => dismiss(job.id)}>
                    <Close size={11} />
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
