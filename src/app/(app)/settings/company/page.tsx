import { companyLogoAction, updateCompanyAction } from "@/app/actions/settings";
import { CompanyFields } from "@/components/company-fields";
import { ActionForm, FileField, SubmitButton } from "@/components/forms";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import { getCompany, LOGO_RULE, type LogoVariant } from "@/domain/companies";
import { db } from "@/lib/db";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Company details" };

const LOGO_HINT = `${LOGO_RULE.typesLabel}, up to ${LOGO_RULE.maxLabel}. A wide logo with a transparent background looks best.`;

export default async function CompanySettingsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="company settings" />;
  const company = await getCompany(db(), ctx);
  const name = company.trade_name || company.legal_name;
  return (
    <>
      <PageHeader
        title="Company details"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="These details identify the company on invoices and in the GST/HST settings."
        actions={company.is_demo ? <Badge tone="warn">Demo company</Badge> : null}
      />
      {company.is_demo ? (
        <Notice tone="warn">
          This is the demo company. Resetting the demo data restores these details; your own company is never
          touched by a demo reset.
        </Notice>
      ) : null}
      <div className="card" style={{ maxWidth: 960 }}>
        <ActionForm action={updateCompanyAction} className="stack-form" aria-label="Company details">
          <input type="hidden" name="revision" value={company.revision} />
          <CompanyFields values={company} />
          <dl className="kv">
            <dt>Province</dt>
            <dd>{company.province === "ON" ? "Ontario" : company.province} (fixed for the first release)</dd>
            <dt>Currency</dt>
            <dd>{company.currency} — Canadian dollars (fixed)</dd>
          </dl>
          <div className="form-actions">
            <SubmitButton>Save company details</SubmitButton>
          </div>
        </ActionForm>
      </div>

      <section className="card" style={{ maxWidth: 960 }} aria-labelledby="logo-h">
        <div>
          <h2 id="logo-h">Logo</h2>
          <p className="muted small">
            Shown at the top of the menu for everyone in this company, in place of the standard truck mark.
          </p>
        </div>
        <div className="grid grid-2 logo-slots">
          <LogoSlot
            variant="light"
            title="Main logo"
            help="Used in the Light theme, and in the Dark theme when there is no Dark-theme version."
            fileId={company.logo_file_id}
            companyName={name}
          />
          <LogoSlot
            variant="dark"
            title="Dark-theme version (optional)"
            help="A light-coloured version for the Dark theme. Without it, the main logo sits on a white panel."
            fileId={company.logo_dark_file_id}
            fallbackFileId={company.logo_file_id}
            companyName={name}
          />
        </div>
      </section>
    </>
  );
}

function LogoSlot({
  variant,
  title,
  help,
  fileId,
  fallbackFileId,
  companyName,
}: {
  variant: LogoVariant;
  title: string;
  help: string;
  fileId: string | null;
  /** Dark theme only: the main logo, shown on a white panel when there is no Dark-theme version. */
  fallbackFileId?: string | null;
  companyName: string;
}) {
  const shown = fileId ?? fallbackFileId ?? null;
  const onPanel = !fileId && Boolean(fallbackFileId);
  // The Dark-theme version only makes sense next to a main logo.
  const canUpload = variant === "light" || Boolean(fallbackFileId);
  const fileLabel = variant === "light" ? "Main logo file" : "Dark-theme logo file";
  return (
    <div className="logo-slot">
      <h3>{title}</h3>
      <p className="meta">{help}</p>
      <div
        className={`logo-preview logo-preview-${variant}`}
        role="group"
        aria-label={variant === "light" ? "Preview on the Light theme" : "Preview on the Dark theme"}
      >
        {shown ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/logo/${shown}`}
            alt={`${companyName} logo`}
            className={onPanel ? "logo-on-panel" : undefined}
          />
        ) : (
          <span className="meta">{variant === "light" ? "No logo yet" : "Upload the main logo first"}</span>
        )}
      </div>
      {canUpload || fileId ? (
        // One form, so its message stays in place after either button.
        <ActionForm action={companyLogoAction} className="stack-form" resetOnSuccess aria-label={title}>
          <input type="hidden" name="variant" value={variant} />
          {canUpload ? (
            <FileField label={fileLabel} hint={LOGO_HINT} accept="image/png,image/jpeg,.png,.jpg,.jpeg" />
          ) : null}
          <div className="actions">
            {canUpload ? (
              <SubmitButton small name="intent" value="upload" pendingLabel="Saving…">
                {fileId ? "Replace logo" : "Upload logo"}
              </SubmitButton>
            ) : null}
            {fileId ? (
              <SubmitButton small variant="secondary" name="intent" value="remove" pendingLabel="Saving…">
                {variant === "light" ? "Remove logo" : "Remove Dark-theme logo"}
              </SubmitButton>
            ) : null}
          </div>
        </ActionForm>
      ) : null}
    </div>
  );
}
