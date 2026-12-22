import { describe, expect, it } from "vitest";
import { getCompany, getCompanyLogoFile, removeCompanyLogo, setCompanyLogo } from "@/domain/companies";
import { readStoredFile } from "@/server/storage";
import { fileFrom, JPEG_START, solidPng } from "../images";
import { db, join, newCompany, newUser, sql } from "./helpers";

const png = (name = "logo.png") => fileFrom(solidPng(120, 40, [0, 105, 180, 255]), name, "image/png");

async function logoEvents(companyId: string) {
  return db().many<{ operation: string; details: Record<string, unknown> }>(sql`
    SELECT operation, details FROM audit_event
    WHERE company_id = ${companyId} AND operation LIKE 'company.logo%' ORDER BY id`);
}

describe("company logo", async () => {
  const admin = await newUser("LogoAdmin");
  const a = await newCompany(admin, "Logo Test Haulage Ltd.");
  const b = await newCompany(admin, "Other Logo Test Ltd.");
  const clerkUser = await newUser("LogoClerk");
  const clerk = await join(a.companyId, clerkUser, ["office_clerk"]);

  it("an Administrator sets the logo; the file is kept privately and the change is recorded", async () => {
    const before = await getCompany(db(), a.ctx);
    const r = await setCompanyLogo(a.ctx, "light", png());
    const after = await getCompany(db(), a.ctx);
    expect(after.logo_file_id).toBe(r.fileId);
    expect(after.logo_dark_file_id).toBeNull();
    // A logo change does not block someone saving the address at the same moment.
    expect(after.revision).toBe(before.revision);
    const file = await getCompanyLogoFile(db(), a.ctx, r.fileId);
    expect(file?.content_type).toBe("image/png");
    expect((await readStoredFile(file!.storage_key)).subarray(1, 4).toString("ascii")).toBe("PNG");
    const events = await logoEvents(a.companyId);
    expect(events.map((e) => e.operation)).toEqual(["company.logo_set"]);
    expect(events[0]?.details).toMatchObject({ variant: "light", file_id: r.fileId, replaced_file_id: null });
  });

  it("a JPEG works too, and the Dark-theme version is kept separately", async () => {
    const r = await setCompanyLogo(a.ctx, "dark", fileFrom(JPEG_START, "logo-white.jpg", "image/jpeg"));
    const company = await getCompany(db(), a.ctx);
    expect(company.logo_dark_file_id).toBe(r.fileId);
    expect(company.logo_file_id).not.toBeNull();
    expect((await getCompanyLogoFile(db(), a.ctx, r.fileId))?.content_type).toBe("image/jpeg");
  });

  it("replacing the logo keeps the old file for the change history", async () => {
    const old = (await getCompany(db(), a.ctx)).logo_file_id!;
    const r = await setCompanyLogo(a.ctx, "light", png("new-logo.png"));
    expect((await getCompany(db(), a.ctx)).logo_file_id).toBe(r.fileId);
    const kept = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM stored_file WHERE id = ${old}`,
    );
    expect(kept.n).toBe(1);
    // The old file is no longer served as the logo.
    expect(await getCompanyLogoFile(db(), a.ctx, old)).toBeNull();
    expect((await logoEvents(a.companyId)).at(-1)?.details).toMatchObject({ replaced_file_id: old });
  });

  it("only PNG or JPEG files up to 2 MB are accepted, checked by content not by name", async () => {
    const pdf = fileFrom(Buffer.from("%PDF-1.4\n%test\n"), "logo.png", "image/png");
    await expect(setCompanyLogo(a.ctx, "light", pdf)).rejects.toMatchObject({
      code: "validation",
      fieldErrors: { file: "Only PNG or JPEG files can be used." },
    });
    const text = fileFrom(Buffer.from("not an image"), "logo.png", "image/png");
    await expect(setCompanyLogo(a.ctx, "light", text)).rejects.toMatchObject({ code: "validation" });
    const big = Buffer.concat([solidPng(4, 4, [0, 0, 0, 255]), Buffer.alloc(2 * 1024 * 1024)]);
    await expect(setCompanyLogo(a.ctx, "light", fileFrom(big, "big.png", "image/png"))).rejects.toMatchObject(
      {
        code: "validation",
        fieldErrors: { file: "Files can be up to 2 MB." },
      },
    );
    await expect(setCompanyLogo(a.ctx, "light", null)).rejects.toMatchObject({ code: "validation" });
    await expect(setCompanyLogo(a.ctx, "banner", png())).rejects.toMatchObject({ code: "validation" });
  });

  it("people who are not Administrators cannot change the logo", async () => {
    await expect(setCompanyLogo(clerk, "light", png())).rejects.toMatchObject({ code: "forbidden" });
    await expect(removeCompanyLogo(clerk, "light")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("another company cannot load or borrow this company's logo", async () => {
    const logo = (await getCompany(db(), a.ctx)).logo_file_id!;
    expect(await getCompanyLogoFile(db(), b.ctx, logo)).toBeNull();
    await expect(
      db().exec(sql`UPDATE company SET logo_file_id = ${logo} WHERE id = ${b.companyId}`),
    ).rejects.toThrow();
  });

  it("removing the logo stops using it but keeps the file for the change history", async () => {
    const logo = (await getCompany(db(), a.ctx)).logo_file_id!;
    expect(await removeCompanyLogo(a.ctx, "light")).toEqual({ removed: true });
    expect((await getCompany(db(), a.ctx)).logo_file_id).toBeNull();
    expect(await getCompanyLogoFile(db(), a.ctx, logo)).toBeNull();
    const kept = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM stored_file WHERE id = ${logo}`,
    );
    expect(kept.n).toBe(1);
    expect((await logoEvents(a.companyId)).at(-1)).toMatchObject({
      operation: "company.logo_removed",
      details: { variant: "light", file_id: logo },
    });
    expect(await removeCompanyLogo(a.ctx, "light")).toEqual({ removed: false });
  });
});
