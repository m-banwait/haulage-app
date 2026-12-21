import { PayeeDetailPage } from "@/components/payee-pages";
import type { SearchParams } from "@/server/page";

export const metadata = { title: "Broker" };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const { id } = await params;
  return <PayeeDetailPage type="broker" id={id} searchParams={searchParams} />;
}
