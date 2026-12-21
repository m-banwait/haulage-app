import { PayeeListPage } from "@/components/payee-pages";
import type { SearchParams } from "@/server/page";

export const metadata = { title: "Drivers" };

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return <PayeeListPage type="driver" searchParams={searchParams} />;
}
