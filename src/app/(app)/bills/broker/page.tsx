import { BillQueuePage } from "@/components/bill-queue";
import type { SearchParams } from "@/server/page";

export const metadata = { title: "Broker bills" };

export default function BrokerBillsPage({ searchParams }: { searchParams: SearchParams }) {
  return <BillQueuePage kind="broker" searchParams={searchParams} />;
}
