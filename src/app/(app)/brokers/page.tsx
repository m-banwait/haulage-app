import { PayeeListPage } from "@/components/payee-pages";
import type { SearchParams } from "@/server/page";

export const metadata = { title: "Brokers" };

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return <PayeeListPage type="broker" searchParams={searchParams} />;
}
