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

## Invoicing (v0.2)

These are pilot defaults from the workplan. All can be changed later.

- **Who:** only the Administrator and Finance roles see and make invoices. Changing a customer's
  sales tax rule needs the GST/HST settings permission (Administrator and Finance).
- **One line per ticket.** A ticket can be on only one draft or issued invoice at a time. The
  database enforces this, so two people adding the same ticket at the same moment cannot both
  succeed. The other person sees who holds it and since when.
- **Price:** the customer price recorded when the ticket was approved. If none was recorded, the
  price in force on the service date is used, in this order: job and material, job, material, then
  the customer's general price. A missing price blocks issue until someone sets one on the line
  with a reason. Prices are before tax unless a rate is marked as including tax.
- **HST:** each line's amount is rounded to the cent first, then its HST is calculated and rounded
  (half a cent rounds up), then the lines are added. The HST rate is the one in your dated rate
  schedule on the invoice date.
- **Where the work counts for tax:** the province of the drop-off site, or of the pickup site if
  there is no drop-off, or Ontario if neither is known. Only Ontario HST is calculated. Work in any
  other province, and customers whose rule is "needs review", are held for tax review and cannot
  be issued.
- **Customer tax rule:** standard HST by default. Zero-rated freight and exempt need a written
  reason and evidence; zero-rated freight also needs the carrier roles. The app never picks a rule
  from the truck, the payer's address or a broker.
- **Invoice date:** left empty, it is the day you issue it. It cannot be in the future, and its
  GST/HST reporting period must exist and be open. The HST is recorded in that period when the
  invoice is issued, not when it is paid.
- **Terms:** the invoice's own terms, else the customer's, else the company default (Net 30). The
  due date is the invoice date plus the terms.
- **Numbers:** INV-1001 and CN-1001 onward, per company. You can set the next number in Settings →
  Invoicing, for example to continue after your old invoices. A number is given only when an
  invoice is issued, so discarded drafts leave no gaps.
- **Old work:** a ticket worked more than 30 days before the invoice date is a warning, not a block.
  The note is kept with its tax record.
- **The PDF** is made once, when the invoice is issued, and stored. Downloads always return that
  same file, even after a rate or address changes. Driver and broker names and pay rates are never
  printed. A draft preview is marked "PREVIEW - NOT ISSUED".
- **Sending:** the app does not send email. You download the PDF, send it yourself, and record the
  date, method and recipient.
- **Corrections:** an issued invoice is never edited or deleted. It is credited in full by a credit
  note dated today, in an open period, and the HST is reversed in that period. A replacement draft
  with the same tickets can be started straight away. Partial credits are not in v1.
- **Drafts:** discarding a draft needs a reason and frees its tickets. A ticket on a draft or issued
  invoice cannot be reopened for correction until it is taken off.
- **Demo:** the demo company includes one issued invoice (INV-1001, Bluewater Paving, recorded as
  emailed to a `.test` address; nothing is actually sent) and one draft for Stonebridge Aggregates.

## Receipts (v0.3)

These are pilot defaults from the workplan. All can be changed later.

- **Who:** Administrator and Finance record receipts and apply unapplied money. Reversing or moving
  posted money needs its own permission. Settings → Receipts can limit it to Administrators; the
  default allows Finance too. Clerks and reviewers do not see receipts.
- **Numbers:** RC-1001 onward, per company, given when a receipt is posted. The next number can be
  raised in Settings → Receipts but never set back over numbers already used.
- **Currency:** CAD only. A receipt pays only its own customer's tickets.
- **Dates:** the received date cannot be in the future. Money applied when the receipt is posted
  counts from the received date; money applied later counts from the day it is applied. A reversal
  can be dated back, but not before the money was applied, and not in the future.
- **Possible duplicates:** a reference used before for the same company (ignoring case and spaces),
  or the same customer, date and amount, needs a written reason before posting.
- **Exact tickets:** money is always applied to the exact issued invoice line of a ticket, never to
  an invoice as a whole. Nothing is spread automatically. **Fill selected** fills only the tickets
  you tick, in the order shown, up to the amount received.
- **Checks at posting:** the balances are checked again while the tickets are locked. If someone
  else paid a ticket in the meantime, the receipt is not posted, the ticket is marked, and its new
  balance is shown. Your typed amounts are kept.
- **Unapplied money** stays on the receipt for that customer. It must be classified by someone with
  the GST/HST review permission:
  - **Advance for future work:** HST is reported in the period the money was received, at the HST
    rate on that date (none for customers whose rule is zero-rated or exempt). This choice is final.
    When the money later pays a ticket, that HST is taken off again in the invoice's period, so the
    invoice's own HST is not reported twice. It must be the same tax rule as the advance.
  - **Deposit held** or **overpayment:** no HST until the money pays an invoice.
  - If a received date's period is already locked, the HST goes in today's period with a "Review:"
    note.
- **Taking advance money off a ticket** puts that HST deduction back in proportion. When an advance
  is reversed while HST from it is still reported, a tax reviewer decides whether to keep or cancel
  that HST.
- **Corrections:** a posted receipt and its allocations are never edited or deleted. Reversals and
  moves are added beside them with the user, reason and date. A move is one reversal and one new
  allocation saved together, dated today. Reversing a whole receipt (for example, a returned cheque)
  first takes its money off every ticket, then cancels the receipt.
- **Crediting a paid invoice:** the credit form asks to return the money first. That money goes back
  to its receipts as unapplied money, ready for the replacement invoice.
- **Balances:** a ticket is paid, partly paid or unpaid from the money applied to its invoice line.
  An invoice is overdue when its due date has passed and money is still open. Aging buckets are
  not yet due, 1–30, 31–60, 61–90 and over 90 days late, counted from the due date.
- **Balances on a past date** count only money applied, and reversals effective, on or before that
  date.
- **Statement:** an opening balance, then invoices, credit notes, payments and returned payments in
  date order. The closing balance equals open invoices less unapplied money. The default range is
  the last 90 days.
- **Customer receipt PDF:** version 1 is saved when the receipt is posted. Every later change adds a
  new version, and all versions are kept.
- **Payment methods:** EFT, Cheque, Interac e-Transfer, Wire transfer, Cash and Credit card are set
  up for every company, including existing ones. Methods can be renamed or turned off, never
  deleted.
- **Demo:** the demo receipt RC-1001 pays part of INV-1001 for Bluewater Paving by EFT and leaves
  $25.00 unapplied, waiting for a decision.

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
- The **Billing** menu group shows **Invoices** (with the number of drafts) to people who can make
  invoices, and **Receipts** (with the number waiting for a decision) to people who can record
  receipts. Bills join it in v0.4. Overview adds an Invoicing and receipts card: invoiced and
  received this month, open invoices, unapplied money, and approved work not yet invoiced.
- On the receipt screen on a phone, the truck column is hidden, and below 480 px the remaining
  column too, so the amount boxes stay on screen. The review step still shows what remains.
- On the invoice builder, the ticket list combines date and ticket, and quantity and price, so the
  line total stays visible on 1024 px screens without scrolling sideways.
