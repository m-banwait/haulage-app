# Assumptions and decisions

These are the choices made while building. Items marked **(your decision)** came from you; the rest
are reversible defaults. Tell me if any should change.

## Setup and data

- **(your decision)** There is one demo company: **Ridgeline Haulage (Demo) Ltd.** Its people, trucks,
  customers and tickets are invented. The demo `.test` email addresses cannot receive mail.
- **(your decision)** You set up your real company yourself in the app, using the New company form and
  the setup checklist. Its details are never written into code, tests or demo data.
- **(your decision)** Data is stored on this computer in Docker volumes. The app listens only on this
  computer (`127.0.0.1`), not on your network.
- **Reset demo** deletes and reloads only the demo company. The database itself refuses to delete any
  other company. Database changes in later versions are made forward only and keep existing data.
- **Backup** writes a database file and an attachments file, named with the date and time in UTC.
  Restore is planned for v1.0 (L04).
- The passwords and sign-in secret in `docker-compose.yml` are for this computer only. A shared or
  cloud setup must use new secrets (planned in `infra/`).

## People and access

- **(your decision)** Administrators add people with a starting password. Each person changes their
  own password from the user menu. An administrator can also set a new starting password for someone.
  No email is sent, so there is no "forgot password" link.
- **(your decision)** The person who entered a ticket may approve it, if they have the Reviewer or
  Administrator role. The history shows who entered and who approved.
- **(your decision)** Only the Administrator and Finance roles see customer prices and pay rates.
- Only accounts marked as company creators can create companies. The demo `admin@demo.test` account
  is one. Accounts added in Settings → Users are not; they can only work in the companies they belong
  to. **(your decision needed)** Should your own account also be allowed to create companies?
- Drivers are independent contractors. They are payee records, not user accounts.

## Tickets and fleet

- One workslip is one separately payable ticket. Each approved ticket has exactly one payee: a
  company driver for an own truck, or the broker for a brokered truck. The database enforces this.
- A driver's name written on a brokered ticket is kept for reference only. It never creates a driver
  assignment.
- Truck assignments and unit numbers are dated. The start date is included and the end date is not.
  A truck can be unassigned between jobs.
- If a truck had two drivers that day, the ticket needs a start time, or the person entering it picks
  the shift.
- **Possible duplicates** are tickets with the same ticket number from the same issuer, or the same
  truck, service date, customer and job. Tickets split from the same paper sheet are not compared
  with each other. A reviewer must record a reason before approving a flagged ticket.
- A ticket with no printed number uses an internal reference, and a reason is required.
- Hours are compared with start, end and breaks. A difference over 3 minutes is flagged for review,
  not blocked. Work past midnight needs an explicit end date.
- Weights are stored as written and also converted to metric tonnes for totals. The conversions
  cover short tons, kilograms and pounds.
- A missing rate does not block approval. When rates exist, the ones in force on the service date are
  recorded at approval, and later rate changes never reprice the ticket.
- Evidence is optional: PDF, JPEG, PNG, WebP or HEIC, up to 15 MB. The file type is checked from the
  file's content. Files are served only to signed-in members of the company that owns them.

## GST/HST

- **(your decision)** The demo company files GST/HST monthly. A new company's filing method and
  frequency stay "not confirmed" until you enter them, and the setup checklist shows them as missing.
- Province is Ontario and currency is CAD. Dates follow the company time zone: Eastern (Toronto), or
  Central for northwestern Ontario.
- Default deadlines: monthly and quarterly filers file and pay one month after the period ends. Annual
  corporations get three months. Annual individuals with a December 31 year-end file by June 15 and
  pay by April 30. Each period's dates can be edited.
- A contractor's GST/HST registration is recorded on their own driver or broker record, with dates
  and evidence. The company's registration says nothing about theirs.

## Design

- **(your decision)** There is no "DTA page". The design follows section 9 of the workplan. The
  accent is #0084DD, buttons with white text use #0069B4, and the font is Inter.
- **Company logo** (added on request, 21 December 2026). Each company can upload its own logo in
  Settings → Company details. Only Administrators can change it.
  - Only PNG or JPEG files up to 2 MB are accepted, checked by the file's content, not its name.
    SVG is refused because an SVG file can carry scripts. PNG and JPEG also fit into invoice PDFs
    later.
  - An optional Dark-theme version is shown when someone uses the Dark theme. Without it, the main
    logo sits on a white panel so dark artwork stays readable.
  - On screens 1024–1279 px wide the menu shows icons only, and the logo shrinks to fit that narrow
    column.
  - A replaced or removed logo file is kept for the change history, like removed attachments.
  - Changing the logo does not count as editing the company details, so it never blocks someone
    saving the address at the same moment.
  - A demo reset removes the demo company's logo along with its other data.
- Billing (invoices, receipts, bills) is hidden from the navigation until v0.2–v0.4. Overview shows
  work counts only, as the workplan says for v0.1.
