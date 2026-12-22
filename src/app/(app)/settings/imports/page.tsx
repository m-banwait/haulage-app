import { commitDirectoryAction, previewDirectoryAction } from "@/app/actions/launch";
import { CsvImport } from "@/components/csv-import";
import { Forbidden, PageHeader, Tabs } from "@/components/ui";
import {
  DIRECTORY_IMPORTS,
  DIRECTORY_KINDS,
  isDirectoryKind,
  type DirectoryKind,
} from "@/domain/directoryImport";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Imports" };

const ORDER_NOTE: Partial<Record<DirectoryKind, string>> = {
  jobs: "Import customers and sites first: each job names its customer and sites.",
  customer_rates: "Import customers and jobs first. Units use their codes, such as h, t or load.",
  pay_rates:
    "Import drivers and brokers first. A rate per_unit needs a unit; flat_ticket pays one amount per ticket.",
};

export default async function ImportsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const ctx = await requireCtx();
  const allowed = DIRECTORY_KINDS.filter((k) => can(ctx, DIRECTORY_IMPORTS[k].permission));
  if (allowed.length === 0) return <Forbidden what="imports" />;
  const sp = await searchParams;
  const kind: DirectoryKind = isDirectoryKind(sp.kind) && allowed.includes(sp.kind) ? sp.kind : allowed[0]!;
  const def = DIRECTORY_IMPORTS[kind];

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Imports"
        subtitle="Bring your lists in from spreadsheets. Each file is checked row by row before anything is saved, and importing the same file twice adds nothing twice."
      />
      <Tabs
        current={kind}
        tabs={[
          ...allowed.map((k) => ({
            key: k,
            label: DIRECTORY_IMPORTS[k].label,
            href: `/settings/imports?kind=${k}`,
          })),
          ...(can(ctx, "fleet.manage") ? [{ key: "trucks", label: "Trucks", href: "/fleet/import" }] : []),
        ]}
      />
      <p className="small muted">
        {ORDER_NOTE[kind] ??
          "Names already in the app are shown and skipped, never changed. Set status to archived to bring in a record that is no longer used."}
      </p>
      <CsvImport
        key={kind}
        preview={previewDirectoryAction}
        commit={commitDirectoryAction}
        hidden={{ kind }}
        sampleCsv={def.sample}
        sampleName={`${kind}-template.csv`}
        columnsHint={def.columns.join(", ")}
        commitLabel={`Add {n} ${def.label.toLowerCase()}`}
      />
    </>
  );
}
