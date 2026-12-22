import { sql, type Db } from "@/lib/db";
import { readStoredFile } from "@/server/storage";

/** Who a customer document is from and to, read at the moment it is issued. */

export function addressLines(a: {
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
}): string[] {
  const cityLine = [[a.city, a.province].filter(Boolean).join(" "), a.postal_code].filter(Boolean).join("  ");
  return [a.address_line1, a.address_line2, cityLine].filter((x): x is string => Boolean(x && x.trim()));
}

export interface Issuer {
  legalName: string;
  tradeName: string | null;
  address: string[];
  gstNumber: string | null;
  logoFileId: string | null;
}

export async function issuerNow(tx: Db, companyId: string): Promise<Issuer> {
  const c = await tx.one<{
    legal_name: string;
    trade_name: string | null;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
    gst_hst_account: string | null;
    logo_file_id: string | null;
  }>(sql`
    SELECT c.legal_name, c.trade_name, c.address_line1, c.address_line2, c.city, c.province, c.postal_code,
           p.gst_hst_account, c.logo_file_id
    FROM company c LEFT JOIN company_tax_profile p ON p.company_id = c.id WHERE c.id = ${companyId}`);
  return {
    legalName: c.legal_name,
    tradeName: c.trade_name && c.trade_name !== c.legal_name ? c.trade_name : null,
    address: addressLines(c),
    gstNumber: c.gst_hst_account,
    logoFileId: c.logo_file_id,
  };
}

export async function customerNow(tx: Db, companyId: string, customerId: string) {
  const c = await tx.one<{
    name: string;
    legal_name: string | null;
    contact_name: string | null;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
  }>(sql`
    SELECT name, legal_name, contact_name, address_line1, address_line2, city, province, postal_code
    FROM customer WHERE company_id = ${companyId} AND id = ${customerId}`);
  const lines = addressLines(c);
  if (c.contact_name) lines.unshift(`Attn: ${c.contact_name}`);
  return { name: c.legal_name || c.name, address: lines };
}

export async function logoBytes(tx: Db, companyId: string, fileId: string | null): Promise<Buffer | null> {
  if (!fileId) return null;
  const f = await tx.maybeOne<{ storage_key: string; content_type: string }>(sql`
    SELECT storage_key, content_type FROM stored_file WHERE company_id = ${companyId} AND id = ${fileId}`);
  if (!f || !["image/png", "image/jpeg"].includes(f.content_type)) return null;
  try {
    return await readStoredFile(f.storage_key);
  } catch {
    return null;
  }
}
