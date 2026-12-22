import { BillQueuePage } from "@/components/bill-queue";
import type { SearchParams } from "@/server/page";

export const metadata = { title: "Driver bills" };

export default function DriverBillsPage({ searchParams }: { searchParams: SearchParams }) {
  return <BillQueuePage kind="driver" searchParams={searchParams} />;
}
