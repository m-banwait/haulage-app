import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonths,
  elapsedHours,
  instantToZoned,
  isLastDayOfMonth,
  todayIn,
  zonedToInstant,
} from "@/lib/dates";

const TZ = "America/Toronto";

describe("calendar arithmetic", () => {
  it("keeps month-ends at month-end", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-02-28", 1)).toBe("2026-03-31");
    expect(addMonths("2026-04-30", -1)).toBe("2026-03-31");
    expect(addMonths("2026-03-15", 1)).toBe("2026-04-15");
  });
  it("adds days across years", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(isLastDayOfMonth("2026-02-28")).toBe(true);
    expect(isLastDayOfMonth("2028-02-28")).toBe(false);
  });
  it("uses the company time zone for today", () => {
    // 02:30 UTC on Jan 1 is still Dec 31 in Toronto.
    expect(todayIn(TZ, new Date("2027-01-01T02:30:00Z"))).toBe("2026-12-31");
  });
  it("converts local times to instants around daylight saving", () => {
    expect(zonedToInstant("2026-07-01", "08:00", TZ).toISOString()).toBe("2026-07-01T12:00:00.000Z");
    expect(zonedToInstant("2026-12-01", "08:00", TZ).toISOString()).toBe("2026-12-01T13:00:00.000Z");
    expect(instantToZoned(new Date("2026-12-01T13:00:00Z"), TZ)).toEqual({
      date: "2026-12-01",
      time: "08:00",
    });
  });
});

describe("elapsed hours for timed work", () => {
  it("subtracts breaks", () => {
    expect(
      elapsedHours({ serviceDate: "2026-06-10", startTime: "07:00", endTime: "17:30", breakMinutes: 30 }, TZ),
    ).toEqual({
      ok: true,
      hours: 10,
    });
  });
  it("requires an explicit end date after midnight", () => {
    const r = elapsedHours({ serviceDate: "2026-06-10", startTime: "20:00", endTime: "04:00" }, TZ);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.field).toBe("end_date");
  });
  it("counts a night shift when the end date is given", () => {
    expect(
      elapsedHours(
        { serviceDate: "2026-06-10", startTime: "20:00", endDate: "2026-06-11", endTime: "04:00" },
        TZ,
      ),
    ).toEqual({
      ok: true,
      hours: 8,
    });
  });
  it("is correct on the spring-forward night (one hour shorter)", () => {
    // 2026-03-08 02:00 → 03:00 in Toronto.
    expect(
      elapsedHours(
        { serviceDate: "2026-03-07", startTime: "22:00", endDate: "2026-03-08", endTime: "06:00" },
        TZ,
      ),
    ).toEqual({
      ok: true,
      hours: 7,
    });
  });
  it("is correct on the fall-back night (one hour longer)", () => {
    // 2026-11-01 02:00 → 01:00 in Toronto.
    expect(
      elapsedHours(
        { serviceDate: "2026-10-31", startTime: "22:00", endDate: "2026-11-01", endTime: "06:00" },
        TZ,
      ),
    ).toEqual({
      ok: true,
      hours: 9,
    });
  });
  it("rejects an end before the service date and over-long tickets", () => {
    expect(
      elapsedHours(
        { serviceDate: "2026-06-10", startTime: "07:00", endDate: "2026-06-09", endTime: "08:00" },
        TZ,
      ).ok,
    ).toBe(false);
    expect(
      elapsedHours(
        { serviceDate: "2026-06-10", startTime: "07:00", endDate: "2026-06-12", endTime: "08:00" },
        TZ,
      ).ok,
    ).toBe(false);
  });
});
