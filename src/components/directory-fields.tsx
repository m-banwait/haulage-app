import { TextAreaField, TextField } from "./forms";

type Key =
  | "name"
  | "legal_name"
  | "display_name"
  | "business_name"
  | "contact_name"
  | "email"
  | "phone"
  | "address_line1"
  | "address_line2"
  | "city"
  | "province"
  | "postal_code"
  | "payment_terms"
  | "notes";
type Values = Partial<Record<Key, string | null>>;

export function AddressFields({ v = {} }: { v?: Values }) {
  return (
    <>
      <TextField name="email" label="Email" type="email" defaultValue={v.email} />
      <TextField name="phone" label="Phone" defaultValue={v.phone} />
      <TextField name="address_line1" label="Street address" defaultValue={v.address_line1} />
      <TextField name="address_line2" label="Unit or suite" defaultValue={v.address_line2} />
      <TextField name="city" label="City" defaultValue={v.city} />
      <TextField
        name="province"
        label="Province"
        defaultValue={v.province ?? "ON"}
        hint="Two letters, e.g. ON."
        maxLength={2}
      />
      <TextField name="postal_code" label="Postal code" defaultValue={v.postal_code} />
    </>
  );
}

export function CustomerFields({ v = {} }: { v?: Values }) {
  return (
    <div className="form-grid">
      <TextField
        name="name"
        label="Customer name"
        required
        defaultValue={v.name}
        hint="As used on tickets and invoices."
      />
      <TextField name="legal_name" label="Legal name (if different)" defaultValue={v.legal_name} />
      <TextField name="contact_name" label="Contact person" defaultValue={v.contact_name} />
      <AddressFields v={v} />
      <TextAreaField name="notes" label="Notes" defaultValue={v.notes} className="span-all" />
    </div>
  );
}

export function PayeeFields({ type, v = {} }: { type: "driver" | "broker"; v?: Values }) {
  return (
    <div className="form-grid">
      <TextField
        name="legal_name"
        label="Legal name"
        required
        defaultValue={v.legal_name}
        hint={
          type === "driver"
            ? "The contractor's legal name (person or sole proprietor)."
            : "The broker company's legal name."
        }
      />
      <TextField
        name="display_name"
        label="Name shown in the app"
        defaultValue={v.display_name}
        hint="Leave blank to use the legal name."
      />
      {type === "driver" ? (
        <TextField name="business_name" label="Business name (if any)" defaultValue={v.business_name} />
      ) : (
        <TextField name="contact_name" label="Contact person" defaultValue={v.contact_name} />
      )}
      <AddressFields v={v} />
      <TextAreaField
        name="payment_terms"
        label="Payment terms"
        defaultValue={v.payment_terms}
        hint="For example: paid every two weeks, net 15."
      />
      <TextAreaField name="notes" label="Notes" defaultValue={v.notes} />
      <p className="meta span-all">
        {type === "driver"
          ? "Drivers are independent contractors recorded for payment. No app login is created for them."
          : "Brokers supply outside trucks. Their drivers are not recorded as company drivers."}
      </p>
    </div>
  );
}
