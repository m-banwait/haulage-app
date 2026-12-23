import { removeApiKeyAction, saveApiKeyAction, saveScanSettingsAction } from "@/app/actions/scans";
import { formatUsd, readingState } from "@/domain/scans";
import { formatDateTime } from "@/lib/dates";
import {
  ActionButton,
  ActionForm,
  CheckboxField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Scanning" };

export default async function ScanningSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="scanning settings" />;
  const sp = await searchParams;
  const state = await readingState(ctx);
  const s = state.settings;
  const w = state.worker;
  const k = state.apiKey;

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Scanning"
        subtitle="Scanned and photographed tickets become draft workslips. With AI reading on, the drafts come pre-filled for a person to check."
      />
      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card stack" aria-labelledby="key-h">
            <h2 id="key-h">Anthropic API key</h2>
            {sp.key === "removed" && !k.present ? (
              <div role="status">
                <Notice tone="ok">API key removed.{sp.ai === "off" ? " AI reading is now off." : ""}</Notice>
              </div>
            ) : null}
            <p className="small">
              This company&apos;s scans are read with this company&apos;s own key, and Anthropic bills the
              account the key belongs to. Only administrators see this page.
            </p>
            {k.present ? (
              <dl className="kv">
                <div>
                  <dt>Key</dt>
                  <dd>
                    <code>sk-ant-…{k.last4}</code>
                  </dd>
                </div>
                <div>
                  <dt>Check</dt>
                  <dd>
                    {!k.readable ? (
                      <Badge tone="err">Cannot be read on this computer</Badge>
                    ) : k.check_status === "accepted" ? (
                      <Badge tone="ok">✓ Accepted by Anthropic</Badge>
                    ) : k.check_status === "refused" ? (
                      <Badge tone="err">Refused by Anthropic</Badge>
                    ) : (
                      <Badge tone="warn">Not checked yet</Badge>
                    )}
                    {k.checked_at ? (
                      <span className="small muted"> {formatDateTime(k.checked_at, ctx.timezone)}</span>
                    ) : null}
                  </dd>
                </div>
                {!k.readable ? (
                  <div>
                    <dt>Why</dt>
                    <dd>
                      It was saved on another computer (for example, before a backup was restored here). Enter
                      the key again below.
                    </dd>
                  </div>
                ) : k.check_note ? (
                  <div>
                    <dt>Note</dt>
                    <dd>{k.check_note}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Added</dt>
                  <dd>
                    {formatDateTime(k.set_at, ctx.timezone)}
                    {k.set_by_name ? `, by ${k.set_by_name}` : ""}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="small">
                <Badge tone="warn">No key yet</Badge> Add one before turning on AI reading.
              </p>
            )}
            <ActionForm
              action={saveApiKeyAction}
              resetOnSuccess
              className="stack-form"
              aria-label="Save the API key"
            >
              <TextField
                name="api_key"
                type="password"
                autoComplete="off"
                label={k.present ? "New API key" : "API key"}
                hint="Create one at console.anthropic.com, under API keys. It starts with sk-ant-. It is stored encrypted and never shown again: only its last 4 characters appear here."
              />
              <div>
                <SubmitButton pendingLabel="Checking with Anthropic…">
                  {k.present ? "Replace key" : "Save key"}
                </SubmitButton>
              </div>
            </ActionForm>
            {k.present ? (
              <div>
                <ActionButton
                  action={removeApiKeyAction}
                  variant="danger"
                  confirm="Remove this company's API key? AI reading is turned off, and new scans are split by hand."
                >
                  Remove key
                </ActionButton>
              </div>
            ) : null}
          </section>
          <section className="card stack" aria-labelledby="ai-h">
            <h2 id="ai-h">AI reading</h2>
            <Notice tone={state.willRead && state.readerWorking ? "ok" : "plain"}>{state.message}</Notice>
            <ActionForm action={saveScanSettingsAction} className="stack-form" aria-label="Scanning settings">
              <input type="hidden" name="revision" value={s.revision} />
              {s.data_approved_at ? (
                <p className="small">
                  <Badge tone="ok">✓ Approved</Badge> How ticket images are handled was approved by{" "}
                  {s.data_approved_by_name ?? "an administrator"} on{" "}
                  {formatDateTime(s.data_approved_at, ctx.timezone)}.
                  {s.data_approval_note ? <> Note: {s.data_approval_note}</> : null}
                </p>
              ) : (
                <div className="stack">
                  <h3 className="small-heading">Before turning it on</h3>
                  <ul className="small">
                    <li>
                      Each scan is sent to Anthropic&apos;s API, where Claude reads it twice, independently.
                      Tickets show customer names, sites, truck numbers, driver names and signatures.
                    </li>
                    <li>
                      Under Anthropic&apos;s commercial terms, API data is not used to train models. It is
                      kept for a limited time under Anthropic&apos;s data retention policy. Check the current
                      terms and your customer agreements before approving.
                    </li>
                    <li>
                      If Claude&apos;s safety checks decline a page, the request is retried on another Claude
                      model in the same call (server-side fallback). Nothing else is sent anywhere.
                    </li>
                    <li>
                      Reading only fills in drafts. A person checks every ticket against the image; nothing is
                      approved, invoiced or paid by the reading.
                    </li>
                  </ul>
                  <CheckboxField
                    name="approve_data"
                    label="I approve sending this company's ticket images to Anthropic to be read"
                  />
                  <TextAreaField
                    name="data_approval_note"
                    label="Note (optional)"
                    hint="For example, who agreed and where the decision is written down."
                    rows={2}
                  />
                </div>
              )}
              <CheckboxField
                name="ai_enabled"
                label="Read new scans with AI"
                hint="Needs the API key above. Off: scans are stored and you split them into tickets by hand."
                defaultChecked={s.ai_enabled}
              />
              <TextField
                name="monthly_budget"
                label="Monthly limit (US dollars)"
                hint="Reading stops for the rest of the month when the estimated cost reaches this. Leave empty for no limit."
                inputMode="decimal"
                defaultValue={
                  s.monthly_budget_cents === null ? "" : (s.monthly_budget_cents / 100).toFixed(2)
                }
              />
              <TextField
                name="max_pages"
                label="Most pages to read in one file"
                hint="Longer files are split by hand, or uploaded in parts."
                type="number"
                min="1"
                max="300"
                defaultValue={s.max_pages}
              />
              <div>
                <SubmitButton>Save</SubmitButton>
              </div>
            </ActionForm>
          </section>
        </div>
        <aside className="stack">
          <section className="card stack" aria-labelledby="worker-h">
            <h2 id="worker-h">Scan worker</h2>
            {w ? (
              <dl className="kv">
                <div>
                  <dt>State</dt>
                  <dd>
                    {w.fresh ? (
                      w.reader === "none" ? (
                        <Badge tone="warn">Running, not reading</Badge>
                      ) : (
                        <Badge tone="ok">✓ Running</Badge>
                      )
                    ) : (
                      <Badge tone="err">Not running</Badge>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Reader</dt>
                  <dd>
                    {w.reader === "anthropic"
                      ? `Claude (${w.model})`
                      : w.reader === "fake"
                        ? "Test reader"
                        : "None"}
                  </dd>
                </div>
                {w.note && w.reader === "none" ? (
                  <div>
                    <dt>Why</dt>
                    <dd>{w.note}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Last seen</dt>
                  <dd>{formatDateTime(w.last_seen_at, ctx.timezone)}</dd>
                </div>
              </dl>
            ) : (
              <p className="small">The scan worker has never run on this computer.</p>
            )}
            <p className="small muted">
              The worker reads each company&apos;s scans with that company&apos;s own API key. It is the only
              part of the app that decrypts the key.
            </p>
          </section>
          <section className="card stack" aria-labelledby="cost-h">
            <h2 id="cost-h">This month</h2>
            <p className="stat-value">{formatUsd(state.monthCostMicroUsd)}</p>
            <p className="small muted">
              Estimated from the tokens used
              {s.monthly_budget_cents !== null
                ? `, of a ${formatUsd(s.monthly_budget_cents * 10_000)} limit`
                : ""}
              . Your Anthropic invoice is the final figure. Details are in Reports → Scanning.
            </p>
          </section>
        </aside>
      </div>
    </>
  );
}
