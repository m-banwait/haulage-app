"use client";

import { AlertCircle, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type ReactNode,
  type FormEvent,
} from "react";
import type { ActionResult, FormAction } from "@/server/action";

interface FormState {
  pending: boolean;
  fieldErrors: Record<string, string>;
}

const FormContext = createContext<FormState>({ pending: false, fieldErrors: {} });

export function useFormState() {
  return useContext(FormContext);
}

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
        (Number(c) ^ ((Math.random() * 16) >> (Number(c) / 4))).toString(16),
      );
}

/**
 * A form that calls a server action without reloading or clearing what the user typed.
 * Each submission carries a request key, so a retry after a dropped connection returns the
 * original result instead of saving twice. The key changes only after a success.
 */
export function ActionForm({
  action,
  children,
  className,
  confirm,
  resetOnSuccess = false,
  successMessage,
  showSuccess = true,
  id,
  "aria-label": ariaLabel,
}: {
  action: FormAction;
  children: ReactNode;
  className?: string;
  confirm?: string;
  resetOnSuccess?: boolean;
  successMessage?: string;
  showSuccess?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  // One key per intended save: a retry after a lost reply reuses it, so the server saves once.
  const requestKey = useRef<string | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!result || result.ok) return;
    const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    (invalid ?? messageRef.current)?.focus();
  }, [result]);

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    if (confirm && !window.confirm(confirm)) return;
    const form = e.currentTarget;
    const submitter = (e.nativeEvent as unknown as { submitter?: HTMLElement | null }).submitter ?? null;
    const fd = new FormData(form, submitter instanceof HTMLButtonElement ? submitter : undefined);
    requestKey.current ??= newKey();
    fd.set("requestKey", requestKey.current);
    startTransition(async () => {
      let r: ActionResult;
      try {
        r = await action(fd);
      } catch {
        r = {
          ok: false,
          message:
            "The server could not be reached. Your entries are still here — try again. A retry will not save twice.",
        };
      }
      setResult(r);
      if (r.ok) {
        requestKey.current = null;
        if (r.redirectTo) {
          router.push(r.redirectTo);
          return;
        }
        if (resetOnSuccess) form.reset();
      }
    });
  }

  const fieldErrors = result && !result.ok ? (result.fieldErrors ?? {}) : {};
  const message =
    result && !result.ok
      ? result.message
      : result?.ok && showSuccess && !result.redirectTo
        ? (result.message ?? successMessage)
        : null;

  return (
    <FormContext.Provider value={{ pending, fieldErrors }}>
      <form ref={formRef} onSubmit={onSubmit} className={className} id={id} aria-label={ariaLabel} noValidate>
        <div ref={messageRef} tabIndex={-1} aria-live="polite">
          {message ? (
            <div className={`notice ${result?.ok ? "ok" : "err"}`} role={result?.ok ? "status" : "alert"}>
              {result?.ok ? <CheckCircle2 size={18} aria-hidden /> : <AlertCircle size={18} aria-hidden />}
              <div>
                {message}
                {!result?.ok && Object.keys(fieldErrors).length > 0 && fieldErrors._form ? (
                  <div>{fieldErrors._form}</div>
                ) : null}
                {result?.ok && result.data?.link ? (
                  <>
                    {" "}
                    <Link href={String(result.data.link)}>{String(result.data.linkLabel ?? "Open")}</Link>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {children}
      </form>
    </FormContext.Provider>
  );
}

function useFieldIds(name: string) {
  const base = useId();
  const { fieldErrors } = useFormState();
  const error = fieldErrors[name];
  return { id: `${base}-${name}`, hintId: `${base}-${name}-hint`, errorId: `${base}-${name}-error`, error };
}

interface FieldProps {
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
  /** Show a field error stored under a different key (e.g. a constraint that maps to this field). */
  errorKeys?: string[];
}

function FieldShell({
  ids,
  label,
  hint,
  required,
  className,
  children,
  extraError,
}: {
  ids: ReturnType<typeof useFieldIds>;
  label: ReactNode;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
  children: ReactNode;
  extraError?: string;
}) {
  const error = ids.error ?? extraError;
  return (
    <div className={`field ${className ?? ""}`}>
      <label htmlFor={ids.id}>
        {label}
        {required ? (
          <span className="req" aria-hidden>
            *
          </span>
        ) : null}
      </label>
      {children}
      {hint ? (
        <span className="hint" id={ids.hintId}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span className="error" id={ids.errorId}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

function useExtraError(keys?: string[]) {
  const { fieldErrors } = useFormState();
  return keys?.map((k) => fieldErrors[k]).find(Boolean);
}

function describedBy(ids: ReturnType<typeof useFieldIds>, hint: unknown, hasError: boolean) {
  return [hint ? ids.hintId : null, hasError ? ids.errorId : null].filter(Boolean).join(" ") || undefined;
}

export function TextField({
  name,
  label,
  hint,
  required,
  className,
  errorKeys,
  type = "text",
  defaultValue,
  placeholder,
  autoComplete,
  inputMode,
  maxLength,
  autoFocus,
  list,
  step,
  min,
  max,
  onChange,
}: FieldProps & {
  type?: "text" | "email" | "password" | "date" | "time" | "number" | "search";
  defaultValue?: string | number | null;
  placeholder?: string;
  autoComplete?: string;
  inputMode?: "text" | "decimal" | "numeric" | "email";
  maxLength?: number;
  autoFocus?: boolean;
  list?: string;
  step?: string;
  min?: string;
  max?: string;
  onChange?: (value: string) => void;
}) {
  const ids = useFieldIds(name);
  const extra = useExtraError(errorKeys);
  const hasError = Boolean(ids.error ?? extra);
  return (
    <FieldShell
      ids={ids}
      label={label}
      hint={hint}
      required={required}
      className={className}
      extraError={extra}
    >
      <input
        id={ids.id}
        name={name}
        type={type}
        defaultValue={defaultValue ?? undefined}
        placeholder={placeholder}
        autoComplete={autoComplete}
        inputMode={inputMode}
        maxLength={maxLength}
        autoFocus={autoFocus}
        list={list}
        step={step}
        min={min}
        max={max}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        aria-required={required || undefined}
        aria-invalid={hasError || undefined}
        aria-describedby={describedBy(ids, hint, hasError)}
      />
    </FieldShell>
  );
}

export function TextAreaField({
  name,
  label,
  hint,
  required,
  className,
  defaultValue,
  rows = 3,
  maxLength,
}: FieldProps & { defaultValue?: string | null; rows?: number; maxLength?: number }) {
  const ids = useFieldIds(name);
  return (
    <FieldShell ids={ids} label={label} hint={hint} required={required} className={className}>
      <textarea
        id={ids.id}
        name={name}
        rows={rows}
        maxLength={maxLength}
        defaultValue={defaultValue ?? undefined}
        aria-required={required || undefined}
        aria-invalid={Boolean(ids.error) || undefined}
        aria-describedby={describedBy(ids, hint, Boolean(ids.error))}
      />
    </FieldShell>
  );
}

export interface Option {
  value: string;
  label: string;
  group?: string;
  disabled?: boolean;
}

export function SelectField({
  name,
  label,
  hint,
  required,
  className,
  errorKeys,
  options,
  defaultValue,
  placeholder = "Choose…",
  allowEmpty = true,
  onChange,
  value,
}: FieldProps & {
  options: Option[];
  defaultValue?: string | null;
  placeholder?: string;
  allowEmpty?: boolean;
  onChange?: (value: string) => void;
  value?: string;
}) {
  const ids = useFieldIds(name);
  const extra = useExtraError(errorKeys);
  const hasError = Boolean(ids.error ?? extra);
  const groups = new Map<string, Option[]>();
  for (const o of options) {
    const g = o.group ?? "";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(o);
  }
  const controlled = value !== undefined ? { value } : { defaultValue: defaultValue ?? "" };
  return (
    <FieldShell
      ids={ids}
      label={label}
      hint={hint}
      required={required}
      className={className}
      extraError={extra}
    >
      <select
        id={ids.id}
        name={name}
        {...controlled}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        aria-required={required || undefined}
        aria-invalid={hasError || undefined}
        aria-describedby={describedBy(ids, hint, hasError)}
      >
        {allowEmpty ? <option value="">{placeholder}</option> : null}
        {[...groups.entries()].map(([g, opts]) =>
          g ? (
            <optgroup key={g} label={g}>
              {opts.map((o) => (
                <option key={o.value} value={o.value} disabled={o.disabled}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ) : (
            opts.map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
              </option>
            ))
          ),
        )}
      </select>
    </FieldShell>
  );
}

export function CheckboxField({
  name,
  label,
  hint,
  defaultChecked,
  value = "on",
  onChange,
}: {
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  defaultChecked?: boolean;
  value?: string;
  onChange?: (checked: boolean) => void;
}) {
  const id = useId();
  const { fieldErrors } = useFormState();
  const error = fieldErrors[name];
  return (
    <div className="field">
      <label className="check" htmlFor={id} style={{ fontWeight: 500 }}>
        <input
          id={id}
          type="checkbox"
          name={name}
          value={value}
          defaultChecked={defaultChecked}
          onChange={onChange ? (e) => onChange(e.target.checked) : undefined}
          aria-invalid={Boolean(error) || undefined}
        />
        <span>
          {label}
          {hint ? (
            <span className="hint" style={{ display: "block" }}>
              {hint}
            </span>
          ) : null}
        </span>
      </label>
      {error ? <span className="error">{error}</span> : null}
    </div>
  );
}

export function FileField({
  name = "file",
  label,
  hint,
  className,
  accept = "application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.heic,.heif",
}: {
  name?: string;
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  /** Which files the picker offers. The server still checks the real file type. */
  accept?: string;
}) {
  const ids = useFieldIds(name);
  return (
    <FieldShell ids={ids} label={label} hint={hint} className={className}>
      <input
        id={ids.id}
        name={name}
        type="file"
        accept={accept}
        aria-invalid={Boolean(ids.error) || undefined}
        aria-describedby={describedBy(ids, hint, Boolean(ids.error))}
      />
    </FieldShell>
  );
}

export function SubmitButton({
  children,
  variant = "primary",
  name,
  value,
  pendingLabel = "Saving…",
  small,
  disabled,
}: {
  children: ReactNode;
  variant?: "primary" | "secondary" | "danger" | "ok";
  name?: string;
  value?: string;
  pendingLabel?: string;
  small?: boolean;
  disabled?: boolean;
}) {
  const { pending } = useFormState();
  const cls = { primary: "btn btn-primary", secondary: "btn", danger: "btn btn-danger", ok: "btn btn-ok" }[
    variant
  ];
  return (
    <button
      type="submit"
      className={`${cls}${small ? " btn-sm" : ""}`}
      name={name}
      value={value}
      disabled={pending || disabled}
      aria-disabled={pending || disabled || undefined}
    >
      {pending ? pendingLabel : children}
    </button>
  );
}

/** A one-button form (archive, reactivate, approve…) with optional hidden values. */
export function ActionButton({
  action,
  hidden,
  children,
  variant = "secondary",
  confirm,
  small,
  pendingLabel,
}: {
  action: FormAction;
  hidden?: Record<string, string | number | null | undefined>;
  children: ReactNode;
  variant?: "primary" | "secondary" | "danger" | "ok";
  confirm?: string;
  small?: boolean;
  pendingLabel?: string;
}) {
  return (
    <ActionForm action={action} confirm={confirm} className="inline-form">
      {Object.entries(hidden ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v ?? ""} />
      ))}
      <SubmitButton variant={variant} small={small} pendingLabel={pendingLabel}>
        {children}
      </SubmitButton>
    </ActionForm>
  );
}
