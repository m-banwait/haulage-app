"use client";

import { AlertCircle, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import type { ActionResult, FormAction } from "@/server/action";

interface PreviewRow {
  rowNumber: number;
  status: "new" | "already_imported" | "error";
  errors: string[];
  unitNumber: string;
  fleetLabel: string;
  driverName: string | null;
  inServiceFrom: string;
  vehicle: string;
}

interface Preview {
  fileName: string;
  rows: PreviewRow[];
  counts: { new: number; already_imported: number; error: number };
  previousImport: { created_at: string; created_rows: number } | null;
  headerErrors: string[];
}

function newKey() {
  return crypto.randomUUID();
}

const STATUS: Record<PreviewRow["status"], { cls: string; label: string }> = {
  new: { cls: "ok", label: "✓ New" },
  already_imported: { cls: "", label: "Already imported" },
  error: { cls: "err", label: "✕ Error" },
};

/** CSV import with a preview: nothing is saved until "Import" is pressed, and a replay adds nothing. */
export function FleetImport({
  preview: previewAction,
  commit,
  sampleCsv,
}: {
  preview: FormAction;
  commit: FormAction;
  sampleCsv: string;
}) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checked, setChecked] = useState<{ text: string; fileName: string } | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [requestKey, setRequestKey] = useState(() => (typeof crypto !== "undefined" ? newKey() : ""));
  const [pending, start] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  function runPreview(fd: FormData, afterCommit?: ActionResult) {
    start(async () => {
      let r: ActionResult;
      try {
        r = await previewAction(fd);
      } catch {
        r = { ok: false, message: "The server could not be reached. Try again." };
      }
      if (r.ok && r.data?.preview) {
        setPreview(r.data.preview as Preview);
        setChecked({ text: String(r.data.text ?? ""), fileName: String(r.data.fileName ?? "") });
        setResult(afterCommit ?? null);
      } else {
        setPreview(null);
        setChecked(null);
        setResult(r);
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
    const fd = new FormData();
    fd.set("text", checked.text);
    fd.set("file_name", checked.fileName);
    fd.set("requestKey", requestKey);
    start(async () => {
      let r: ActionResult;
      try {
        r = await commit(fd);
      } catch {
        r = {
          ok: false,
          message: "The server could not be reached. Press Import again — it will not add trucks twice.",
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
            <span className="hint">
              Columns: unit_number, ownership (own or brokered), broker, driver, in_service_from, plate, vin,
              make, model, year, notes.
            </span>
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
              placeholder="unit_number,ownership,broker,…"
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
            download="trucks-sample.csv"
          >
            Download sample CSV
          </a>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              if (fileRef.current) fileRef.current.value = "";
              setText(sampleCsv);
              setFileName("sample.csv");
              setPreview(null);
            }}
          >
            Paste the sample
          </button>
        </div>
      </form>

      <div aria-live="polite">
        {result ? (
          <div className={`notice ${result.ok ? "ok" : "err"}`} role={result.ok ? "status" : "alert"}>
            {result.ok ? <CheckCircle2 size={18} aria-hidden /> : <AlertCircle size={18} aria-hidden />}
            <div>
              {result.ok ? result.message : result.message}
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
              <span className="badge ok">{preview.counts.new} new</span>
              <span className="badge">{preview.counts.already_imported} already imported</span>
              <span className="badge err">{preview.counts.error} with errors</span>
            </div>
          </div>
          <div className="stack" style={{ padding: "14px 20px 0" }}>
            {preview.headerErrors.map((h) => (
              <div key={h} className={`notice ${h.startsWith("Unknown") ? "warn" : "err"}`}>
                <AlertCircle size={18} aria-hidden />
                <div>{h}</div>
              </div>
            ))}
            {preview.previousImport ? (
              <div className="notice info">
                <AlertCircle size={18} aria-hidden />
                <div>
                  This exact file was imported before ({preview.previousImport.created_rows} truck
                  {preview.previousImport.created_rows === 1 ? "" : "s"} added). Importing it again adds
                  nothing twice.
                </div>
              </div>
            ) : null}
          </div>
          {preview.rows.length > 0 ? (
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Row
                    </th>
                    <th scope="col">Result</th>
                    <th scope="col">Unit</th>
                    <th scope="col">Fleet</th>
                    <th scope="col">Driver</th>
                    <th scope="col">In service from</th>
                    <th scope="col">Vehicle</th>
                    <th scope="col">Problems</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.rowNumber}>
                      <td className="num">{r.rowNumber}</td>
                      <td>
                        <span className={`badge ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                      </td>
                      <td>
                        <strong>{r.unitNumber || "—"}</strong>
                      </td>
                      <td>{r.fleetLabel}</td>
                      <td>{r.driverName ?? <span className="muted">—</span>}</td>
                      <td className="nowrap">{r.inServiceFrom}</td>
                      <td>{r.vehicle || <span className="muted">—</span>}</td>
                      <td className="small" style={{ color: r.errors.length ? "var(--err-fg)" : undefined }}>
                        {r.errors.length ? r.errors.join(" ") : <span className="muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className="form-actions" style={{ padding: 20 }}>
            <button
              className="btn btn-primary"
              type="button"
              onClick={onCommit}
              disabled={pending || preview.counts.new === 0 || blocking.length > 0}
            >
              {pending
                ? "Working…"
                : `Import ${preview.counts.new} new truck${preview.counts.new === 1 ? "" : "s"}`}
            </button>
            <span className="meta">Rows with errors and rows already imported are skipped.</span>
          </div>
        </section>
      ) : null}
    </div>
  );
}
