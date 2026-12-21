"use client";

import { useId } from "react";
import { useFormState } from "./forms";

/** Role checkboxes with one shared error message (a person needs at least one role). */
export function RoleCheckboxes({
  roles,
  checked,
  legend = "Roles",
}: {
  roles: Array<{ key: string; label: string; description: string }>;
  checked: string[];
  legend?: string;
}) {
  const id = useId();
  const { fieldErrors } = useFormState();
  const error = fieldErrors.roles;
  return (
    <fieldset className="stack" style={{ gap: 6 }} aria-describedby={error ? `${id}-err` : undefined}>
      <legend style={{ fontSize: 15, marginBottom: 6 }}>{legend}</legend>
      {roles.map((r) => (
        <label key={r.key} className="check" style={{ fontWeight: 500 }}>
          <input
            type="checkbox"
            name="roles"
            value={r.key}
            defaultChecked={checked.includes(r.key)}
            aria-invalid={Boolean(error) || undefined}
          />
          <span>
            {r.label}
            <span
              className="hint"
              style={{ display: "block", fontWeight: 400, fontSize: 12.5, color: "var(--text-2)" }}
            >
              {r.description}
            </span>
          </span>
        </label>
      ))}
      {error ? (
        <span className="error" id={`${id}-err`} style={{ color: "var(--err-fg)", fontSize: 13 }}>
          {error}
        </span>
      ) : null}
    </fieldset>
  );
}
