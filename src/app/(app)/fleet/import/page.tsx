import { commitImportAction, previewImportAction } from "@/app/actions/fleet";
import { SAMPLE_CSV } from "@/domain/fleetImport";
import { FleetImport } from "@/components/fleet-import";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Import trucks" };

export default async function FleetImportPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "fleet.manage")) return <Forbidden what="the fleet import" />;
  return (
    <>
      <PageHeader
        title="Import trucks from CSV"
        subtitle="Check the file first: each row shows whether it is new, already imported, or has a problem. Brokers and drivers must already be in your directory."
        crumbs={[{ href: "/fleet", label: "Fleet" }]}
      />
      <FleetImport preview={previewImportAction} commit={commitImportAction} sampleCsv={SAMPLE_CSV} />
    </>
  );
}
