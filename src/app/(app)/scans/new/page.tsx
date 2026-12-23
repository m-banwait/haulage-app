import { readingState } from "@/domain/scans";
import { ScanIntake } from "@/components/scan-intake";
import { Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { scanMaxBytes } from "@/server/scanFiles";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Scan or upload tickets" };

export default async function NewScanPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "workslip.enter")) return <Forbidden what="scanned tickets" />;
  const state = await readingState(ctx);
  return (
    <>
      <PageHeader
        title="Scan or upload tickets"
        subtitle="The original file is kept exactly as received. Every ticket in it becomes a draft workslip for you to check."
        crumbs={[{ href: "/scans", label: "Scans" }]}
      />
      <Notice tone={state.willRead && state.readerWorking ? "info" : "plain"}>{state.message}</Notice>
      <ScanIntake maxMb={Math.round(scanMaxBytes() / 1024 / 1024)} willRead={state.willRead} />
    </>
  );
}
