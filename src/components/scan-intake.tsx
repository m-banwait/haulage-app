"use client";

import { Camera, FileText, RotateCcw, RotateCw, Trash2, Upload, ZoomIn, ZoomOut } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

type Rotation = 0 | 90 | 180 | 270;

interface Item {
  key: string;
  file: File;
  capture: "upload" | "camera";
  preview: string | null;
  rotation: Rotation;
  /** Request key: a retried upload of the same item is stored once. */
  requestKey: string;
  /** confirm: an identical file is already in the app; nothing is stored until the person says so. */
  state: "ready" | "uploading" | "sent" | "error" | "confirm";
  progress: number;
  message: string | null;
  duplicate: { scan: { id: string; number: string } | null; workslips: string[] } | null;
  scan: {
    id: string;
    number: string;
    status: string;
    label: string;
    drafts?: number;
    error?: string | null;
  } | null;
}

const ACCEPT =
  "application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif";

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
        (Number(c) ^ ((Math.random() * 16) >> (Number(c) / 4))).toString(16),
      );
}

function size(bytes: number) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function isPdf(f: File) {
  return f.type === "application/pdf" || /\.pdf$/i.test(f.name);
}

/** Browsers cannot show HEIC; the server converts it. */
function canPreview(f: File) {
  return /^image\/(jpeg|png|webp)$/.test(f.type);
}

/**
 * S01 · Capture or upload scanned tickets. Photos can be turned and checked before sending; each
 * file is uploaded on its own with progress, then its reading is followed here until its drafts
 * are ready.
 */
export function ScanIntake({ maxMb, willRead }: { maxMb: number; willRead: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [zoom, setZoom] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pickRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const retakeFor = useRef<string | null>(null);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(
    () => () => {
      for (const i of itemsRef.current) if (i.preview) URL.revokeObjectURL(i.preview);
    },
    [],
  );

  function update(key: string, change: Partial<Item>) {
    setItems((prev) => prev.map((i) => (i.key === key ? { ...i, ...change } : i)));
  }

  function add(files: FileList | null, capture: Item["capture"]) {
    if (!files || files.length === 0) return;
    const replacing = retakeFor.current;
    retakeFor.current = null;
    const made: Item[] = [...files].map((file) => ({
      key: newKey(),
      file,
      capture,
      preview: canPreview(file) ? URL.createObjectURL(file) : null,
      rotation: 0,
      requestKey: newKey(),
      state: "ready",
      progress: 0,
      message:
        file.size > maxMb * 1024 * 1024
          ? `Larger than ${maxMb} MB. Scan at a lower resolution or split it.`
          : null,
      duplicate: null,
      scan: null,
    }));
    setItems((prev) => {
      if (replacing) {
        const old = prev.find((p) => p.key === replacing);
        if (old?.preview) URL.revokeObjectURL(old.preview);
        return prev.flatMap((p) => (p.key === replacing ? made : [p]));
      }
      return [...prev, ...made];
    });
  }

  function remove(key: string) {
    setItems((prev) => {
      const old = prev.find((p) => p.key === key);
      if (old?.preview) URL.revokeObjectURL(old.preview);
      return prev.filter((p) => p.key !== key);
    });
  }

  function rotate(key: string, by: 90 | -90) {
    setItems((prev) =>
      prev.map((i) =>
        i.key === key ? { ...i, rotation: ((((i.rotation + by) % 360) + 360) % 360) as Rotation } : i,
      ),
    );
  }

  function uploadOne(item: Item, allowDuplicate = false): Promise<void> {
    return new Promise((resolve) => {
      const fd = new FormData();
      fd.set("file", item.file, item.file.name || (item.capture === "camera" ? "photo.jpg" : "scan"));
      fd.set("rotation", String(item.rotation));
      fd.set("capture", item.capture);
      fd.set("requestKey", item.requestKey);
      if (allowDuplicate) fd.set("allow_duplicate", "1");
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/scans");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) update(item.key, { progress: Math.round((e.loaded / e.total) * 100) });
      };
      xhr.onload = () => {
        let body: {
          ok?: boolean;
          code?: string;
          message?: string;
          id?: string;
          number?: string;
          status?: string;
          label?: string;
          duplicate?: Item["duplicate"];
        } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          body = {};
        }
        if (xhr.status === 409 && body.code === "duplicate_file" && body.duplicate) {
          update(item.key, {
            state: "confirm",
            progress: 0,
            message: body.message ?? "This exact file was uploaded before. Upload it again anyway?",
            duplicate: body.duplicate,
          });
        } else if (xhr.status >= 200 && xhr.status < 300 && body.ok && body.id) {
          update(item.key, {
            state: "sent",
            progress: 100,
            message: null,
            duplicate: null,
            scan: {
              id: body.id,
              number: body.number ?? "",
              status: body.status ?? "queued",
              label: body.label ?? "",
            },
          });
        } else {
          update(item.key, {
            state: "error",
            message: body.message ?? "The upload failed. Try again; it will not be stored twice.",
          });
        }
        resolve();
      };
      xhr.onerror = () => {
        update(item.key, {
          state: "error",
          message: "The connection dropped. Try again; it will not be stored twice.",
        });
        resolve();
      };
      update(item.key, { state: "uploading", progress: 0, message: null });
      xhr.send(fd);
    });
  }

  async function uploadAll() {
    setBusy(true);
    for (const item of itemsRef.current) {
      if (item.state === "ready" || item.state === "error") {
        if (item.file.size > maxMb * 1024 * 1024) continue;
        await uploadOne(item);
      }
    }
    setBusy(false);
  }

  // Follow the reading of what was sent until it settles.
  const pendingIds = items
    .filter((i) => i.scan && (i.scan.status === "queued" || i.scan.status === "reading"))
    .map((i) => i.scan!.id);
  const pendingKey = pendingIds.join(",");
  useEffect(() => {
    if (!pendingKey) return;
    const t = setInterval(async () => {
      try {
        const res = await fetch(`/api/scans/status?ids=${pendingKey}`, { cache: "no-store" });
        if (!res.ok) return;
        const body = (await res.json()) as {
          scans: Array<{
            id: string;
            number: string;
            status: string;
            label: string;
            drafts: number;
            error: string | null;
          }>;
        };
        setItems((prev) =>
          prev.map((i) => {
            const s = i.scan && body.scans.find((x) => x.id === i.scan!.id);
            return s ? { ...i, scan: s } : i;
          }),
        );
      } catch {
        // Try again on the next tick.
      }
    }, 3000);
    return () => clearInterval(t);
  }, [pendingKey]);

  async function uploadAnyway(item: Item) {
    setBusy(true);
    await uploadOne(item, true);
    setBusy(false);
  }

  const waiting = items.filter((i) => i.state === "ready" || i.state === "error").length;
  const sent = items.filter((i) => i.scan);

  return (
    <div className="stack">
      <section className="card" aria-labelledby="add-h">
        <h2 id="add-h">Add tickets</h2>
        <p className="small">
          A PDF from the office scanner can hold many tickets, and a page can hold more than one; each ticket
          becomes its own draft with its own pages attached. Photos: one ticket per photo works best, flat and
          in good light.
        </p>
        <div className="row wrap">
          <button type="button" className="btn btn-primary" onClick={() => cameraRef.current?.click()}>
            <Camera size={16} aria-hidden /> Take a photo
          </button>
          <button type="button" className="btn" onClick={() => pickRef.current?.click()}>
            <Upload size={16} aria-hidden /> Choose files
          </button>
          <span className="meta">PDF, JPEG, PNG, WebP or HEIC (iPhone), up to {maxMb} MB each.</span>
        </div>
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          aria-label="Take a photo of a ticket"
          onChange={(e) => {
            add(e.target.files, "camera");
            e.target.value = "";
          }}
        />
        <input
          ref={pickRef}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          aria-label="Choose scanned ticket files"
          onChange={(e) => {
            add(e.target.files, "upload");
            e.target.value = "";
          }}
        />
      </section>

      {items.length > 0 ? (
        <section className="card" aria-labelledby="files-h">
          <div className="row wrap" style={{ justifyContent: "space-between" }}>
            <h2 id="files-h">
              {items.length} file{items.length === 1 ? "" : "s"}
            </h2>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || waiting === 0}
              aria-disabled={busy || waiting === 0 || undefined}
              onClick={uploadAll}
            >
              <Upload size={16} aria-hidden /> {busy ? "Uploading…" : `Upload ${waiting || ""}`.trim()}
            </button>
          </div>
          <ul className="scan-items" aria-live="polite">
            {items.map((i) => (
              <li key={i.key} className="scan-item">
                <div className="scan-thumb" aria-hidden={!i.preview}>
                  {i.preview ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={i.preview}
                      alt={`Preview of ${i.file.name}`}
                      style={{ transform: `rotate(${i.rotation}deg)` }}
                    />
                  ) : (
                    <FileText size={32} aria-hidden />
                  )}
                </div>
                <div className="scan-item-body">
                  <strong className="clip-line" title={i.file.name}>
                    {i.file.name || "Photo"}
                  </strong>
                  <span className="meta">
                    {size(i.file.size)}
                    {isPdf(i.file) ? " · PDF" : ""}
                    {i.rotation ? ` · turned ${i.rotation}°` : ""}
                  </span>
                  {i.state === "uploading" ? (
                    <progress max={100} value={i.progress} aria-label={`Uploading ${i.file.name}`}>
                      {i.progress}%
                    </progress>
                  ) : null}
                  {i.state === "confirm" ? (
                    <div
                      className="notice warn scan-confirm"
                      role="group"
                      aria-label={`${i.file.name} was uploaded before`}
                    >
                      <div>
                        <span>
                          {i.message}
                          {i.duplicate?.scan ? (
                            <>
                              {" "}
                              <Link href={`/scans/${i.duplicate.scan.id}`} target="_blank">
                                Open {i.duplicate.scan.number}
                              </Link>
                            </>
                          ) : null}
                        </span>
                        <span className="meta">
                          Nothing has been stored yet. If you upload it again it is read again, and tickets
                          that already have workslips are flagged as possible duplicates on their new drafts.
                        </span>
                        <div className="row wrap">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy}
                            onClick={() => uploadAnyway(i)}
                          >
                            Upload anyway
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => remove(i.key)}>
                            Don&apos;t upload
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : i.message ? (
                    <span className="error">{i.message}</span>
                  ) : null}
                  {i.scan ? (
                    <span>
                      <Link href={`/scans/${i.scan.id}`}>{i.scan.number}</Link> · {i.scan.label}
                      {i.scan.status === "ready" && i.scan.drafts
                        ? ` · ${i.scan.drafts} draft${i.scan.drafts === 1 ? "" : "s"}`
                        : ""}
                      {i.scan.error ? <span className="meta"> · {i.scan.error}</span> : null}
                    </span>
                  ) : null}
                </div>
                {i.state === "ready" || i.state === "error" ? (
                  <div className="scan-item-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => rotate(i.key, -90)}
                      aria-label={`Turn ${i.file.name} left`}
                      title="Turn left"
                    >
                      <RotateCcw size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => rotate(i.key, 90)}
                      aria-label={`Turn ${i.file.name} right`}
                      title="Turn right"
                    >
                      <RotateCw size={14} aria-hidden />
                    </button>
                    {i.preview ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setZoom(i.key)}
                        aria-label={`Enlarge ${i.file.name}`}
                        title="Enlarge"
                      >
                        <ZoomIn size={14} aria-hidden />
                      </button>
                    ) : null}
                    {i.capture === "camera" ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          retakeFor.current = i.key;
                          cameraRef.current?.click();
                        }}
                      >
                        Retake
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => remove(i.key)}
                      aria-label={`Remove ${i.file.name}`}
                      title="Remove"
                    >
                      <Trash2 size={14} aria-hidden />
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {sent.length > 0 ? (
        <p className="small">
          {willRead
            ? "Each scan is read twice, independently. Drafts appear on the scan's page; nothing is approved without a person."
            : "AI reading is off, so open each scan and split it into tickets by hand."}{" "}
          <Link href="/scans">All scans</Link>
        </p>
      ) : null}

      {zoom ? (
        <ZoomView item={items.find((i) => i.key === zoom) ?? null} onClose={() => setZoom(null)} />
      ) : null}
    </div>
  );
}

function ZoomView({ item, onClose }: { item: Item | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  if (!item?.preview) return null;
  return (
    <dialog ref={ref} className="scan-zoom" onClose={onClose} aria-label={`Preview of ${item.file.name}`}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <strong>{item.file.name}</strong>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setScale((s) => Math.max(0.5, s - 0.5))}
          >
            <ZoomOut size={14} aria-hidden /> Smaller
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setScale((s) => Math.min(4, s + 0.5))}>
            <ZoomIn size={14} aria-hidden /> Larger
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => ref.current?.close()}>
            Close
          </button>
        </div>
      </div>
      <div className="scan-zoom-body">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={item.preview}
          alt={`Preview of ${item.file.name}`}
          style={{ transform: `rotate(${item.rotation}deg) scale(${scale})` }}
        />
      </div>
    </dialog>
  );
}
