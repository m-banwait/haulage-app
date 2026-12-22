"use client";

import { AlertCircle, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import type { ActionResult, FormAction } from "@/server/action";

/** The preview a CSV import action returns, in a shape any import can use. */
export interface CsvPreview {
  fileName: string;
  headers: string[];
  rows: Array<{ rowNumber: number; status: string; errors: string[]; cells: string[] }>;
  counts: Record<string, number>;
  headerErrors: string[];
  notices?: string[];
  summary?: Array<{ label: string; value: string }>;
}

const STATUS: Record<string, { cls: string; label: string }> = {
  new: { cls: "ok", label: "✓ New" },
  exists: { cls: "", label: "Already in the app" },
  already_imported: { cls: "", label: "Already imported" },
  error: { cls: "err", label: "✕ Error" },
};

function newKey() {
  return crypto.randomUUID();
}

/**
 * Choose or paste a CSV, see every row checked, then post. Nothing is saved until the post
 * button is pressed, and a replayed file adds nothing twice.
 */
export function CsvImport({
  preview: previewAction,
  commit,
  sampleCsv,
  sampleName,
  columnsHint,
  hidden,
  commitLabel,
  allOrNothing = false,
  confirm,
}: {
  preview: FormAction;
  commit: FormAction;
  sampleCsv: string;
  sampleName: string;
  columnsHint: string;
  hidden?: Record<string, string>;
  commitLabel: string;
  /** Post only when no row has an error (opening balances). */
  allOrNothing?: boolean;
  confirm?: string;
}) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [checked, setChecked] = useState<{ text: string; fileName: string } | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [requestKey, setRequestKey] = useState(() => (typeof crypto !== "undefined" ? newKey() : ""));
  const [pending, start] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  function withHidden(fd: FormData) {
    for (const [k, v] of Object.entries(hidden ?? {})) fd.set(k, v);
    return fd;
  }

  function runPreview(fd: FormData, afterCommit?: ActionResult) {
    start(async () => {
      let r: ActionResult;
      try {
        r = await previewAction(withHidden(fd));
      } catch {
        r = { ok: false, message: "The server could not be reached. Try again." };
      }
      if (r.ok && r.data?.preview) {
        setPreview(r.data.preview as CsvPreview);
        setChecked({ text: String(r.data.text ?? ""), fileName: String(r.data.fileName ?? "") });
        setResult(afterCommit ?? null);
      } else {
        setPreview(null);
        setChecked(null);
        setResult(afterCommit ?? r);
      }
    });
  }

  function onCheck(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData();
    const file = fileRef.current?.files?.[0];
    if (file) fd.set("file", file);
    else {
      fd.set("text", text);
      fd.set("file_name", fileName || "pasted.csv");
    }
    setRequestKey(newKey());
    runPreview(fd);
  }

  function onCommit() {
    if (!checked) return;
    if (confirm && !window.confirm(confirm)) return;
    const fd = new FormData();
    fd.set("text", checked.text);
    fd.set("file_name", checked.fileName);
    fd.set("requestKey", requestKey);
    start(async () => {
      let r: ActionResult;
      try {
        r = await commit(withHidden(fd));
      } catch {
        r = {
          ok: false,
          message: "The server could not be reached. Press the button again — nothing is added twice.",
        };
      }
      if (r.ok) {
        setRequestKey(newKey());
        const again = new FormData();
        again.set("text", checked.text);
        again.set("file_name", checked.fileName);
        runPreview(again, r);
      } else {
        setResult(r);
      }
    });
  }

  const blocking = preview?.headerErrors.filter((h) => !h.startsWith("Unknown")) ?? [];
  const errors = preview?.counts.error ?? 0;
  const fresh = preview?.counts.new ?? 0;
  const canCommit = Boolean(preview) && fresh > 0 && blocking.length === 0 && (!allOrNothing || errors === 0);

  return (
    <div className="stack" style={{ gap: 18 }}>
      <form className="card stack-form" onSubmit={onCheck} aria-label="Choose a CSV file">
        <h2>1. Choose the file</h2>
        <div className="form-grid">
          <div className="field">
            <label htmlFor={`${ids}-file`}>CSV file</label>
            <input
              id={`${ids}-file`}
              ref={fileRef}
              type="file"
              name="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                setFileName(e.target.files?.[0]?.name ?? "");
                setPreview(null);
              }}
            />
            <span className="hint">Columns: {columnsHint}</span>
          </div>
          <div className="field">
            <label htmlFor={`${ids}-text`}>…or paste the rows</label>
            <textarea
              id={`${ids}-text`}
              rows={5}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setPreview(null);
              }}
            />
          </div>
        </div>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={pending}>
            {pending && !preview ? "Checking…" : "Check file"}
          </button>
          <a
            className="btn"
            href={`data:text/csv;charset=utf-8,${encodeURIComponent(sampleCsv)}`}
            download={sampleName}
          >
            Download template
          </a>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              if (fileRef.current) fileRef.current.value = "";
              setText(sampleCsv);
              setFileName(sampleName);
              setPreview(null);
            }}
          >
            Paste the example
          </button>
        </div>
      </form>

      <div aria-live="polite">
        {result ? (
          <div className={`notice ${result.ok ? "ok" : "err"}`} role={result.ok ? "status" : "alert"}>
            {result.ok ? <CheckCircle2 size={18} aria-hidden /> : <AlertCircle size={18} aria-hidden />}
            <div>
              {result.message}
              {!result.ok && result.fieldErrors?.file ? <div>{result.fieldErrors.file}</div> : null}
              {result.ok && result.data?.link ? (
                <>
                  {" "}
                  <Link href={String(result.data.link)}>{String(result.data.linkLabel ?? "Open")}</Link>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {preview ? (
        <section className="card flush" aria-labelledby={`${ids}-preview`}>
          <div className="card-header">
            <div>
              <h2 id={`${ids}-preview`}>2. Check the preview</h2>
              <p className="meta">
                {preview.fileName} · {preview.rows.length} row{preview.rows.length === 1 ? "" : "s"}
              </p>
            </div>
            <div className="row">
              <span className="badge ok">{fresh} new</span>
              {preview.counts.exists ? (
                <span className="badge">{preview.counts.exists} already in the app</span>
              ) : null}
              <span className="badge">{preview.counts.already_imported ?? 0} already imported</span>
              <span className={`badge ${errors ? "err" : ""}`}>{errors} with errors</span>
            </div>
          </div>
          <div className="stack" style={{ padding: "14px 20px 0" }}>
            {preview.headerErrors.map((h) => (
              <div key={h} className={`notice ${h.startsWith("Unknown") ? "warn" : "err"}`}>
                <AlertCircle size={18} aria-hidden />
                <div>{h}</div>
              </div>
            ))}
            {(preview.notices ?? []).map((n) => (
              <div key={n} className="notice info">
                <AlertCircle size={18} aria-hidden />
                <div>{n}</div>
              </div>
            ))}
            {preview.summary?.length ? (
              <dl className="kv">
                {preview.summary.map((s) => (
                  <div key={s.label}>
                    <dt>{s.label}</dt>
                    <dd className="num">{s.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
          {preview.rows.length > 0 ? (
            <div className="table-wrap tall table-scroll" tabIndex={0} aria-label="Preview rows">
              <table>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Row
                    </th>
                    <th scope="col">Result</th>
                    {preview.headers.map((h) => (
                      <th key={h} scope="col">
                        {h}
                      </th>
                    ))}
                    <th scope="col">Problems</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => {
                    const s = STATUS[r.status] ?? { cls: "", label: r.status };
                    return (
                      <tr key={r.rowNumber}>
                        <td className="num">{r.rowNumber}</td>
                        <td className="nowrap">
                          <span className={`badge ${s.cls}`}>{s.label}</span>
                        </td>
                        {r.cells.map((c, i) => (
                          <td key={i} className="nowrap">
                            {c || <span className="muted">—</span>}
                          </td>
                        ))}
                        <td
                          className="small"
                          style={{ color: r.errors.length ? "var(--err-fg)" : undefined }}
                        >
                          {r.errors.length ? r.errors.join(" ") : <span className="muted">—</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className="form-actions" style={{ padding: 20 }}>
            <button
              className="btn btn-primary"
              type="button"
              onClick={onCommit}
              disabled={pending || !canCommit}
            >
              {pending ? "Working…" : commitLabel.replace("{n}", String(fresh))}
            </button>
            <span className="meta">
              {allOrNothing
                ? errors > 0
                  ? "Fix every row with an error and check the file again. Nothing is posted while any row has an error."
                  : "Rows already imported are skipped. Everything else is posted together."
                : "Rows with errors, rows already in the app and rows already imported are skipped."}
            </span>
          </div>
        </section>
      ) : null}
    </div>
  );
}
