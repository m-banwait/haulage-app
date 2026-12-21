import { isUuid } from "@/domain/common";
import type { RegisterFilters } from "@/domain/workslips";
import { isIsoDate } from "@/lib/dates";

/** One parser for the work register screen and its CSV export, so both return the same records. */
export function parseRegisterFilters(p: Record<string, string | undefined>): RegisterFilters {
  const id = (v: string | undefined) => (v && isUuid(v) ? v : null);
  return {
    from: isIsoDate(p.from) ? p.from : null,
    to: isIsoDate(p.to) ? p.to : null,
    jobId: id(p.job),
    customerId: id(p.customer),
    truckId: id(p.truck),
    driverId: id(p.driver),
    brokerId: id(p.broker),
    status: p.status ?? null,
    q: p.q?.trim() ? p.q.trim().slice(0, 100) : null,
  };
}

export const REGISTER_PARAM_KEYS = [
  "from",
  "to",
  "job",
  "customer",
  "truck",
  "driver",
  "broker",
  "status",
  "q",
  "sort",
  "dir",
] as const;
