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
- **Any driver on any company truck.** A company truck's default driver is optional and only a
  suggestion. A driver can be set on a truck for single days or a run of up to 31 days, without
  changing the default. Each ticket on a company truck records its own driver, and where the choice
  came from: the truck's default, the driver for the day, or chosen on the ticket. The suggestion
  order is the driver for the day, then the default in force at the start time. A day row is never
  deleted: replacing or removing one keeps who did it and why.
- One driver can be default on one truck and set for the day on another; the app does not stop
  this, because a ticket can always name who actually drove.
- If the driver for the day or the default changed after a ticket was saved, approval is blocked
  until someone edits the ticket and confirms who drove. A driver chosen on the ticket itself is
  never second-guessed.
- If a company truck's default changed during the service date and no driver is set for the day,
  the ticket needs a start time or a chosen driver. On a brokered truck it still needs a start time
  or the shift.
- The default driver of a company truck can change or end even after tickets were approved,
  because those tickets keep the driver recorded on them. A broker assignment still cannot be cut
  short over approved work, because the broker is the payee of every ticket on that truck.
- Setting drivers by day is open to Administrators and to anyone who enters tickets. Changing the
  default driver stays with Administrators. A driver who is still set on a truck for today or a
  later day cannot be archived until those days are removed.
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

## Driver and broker bills (v0.4)

These are pilot defaults from the workplan. All can be changed later.

- **Who:** Administrator and Finance see bills, approve them and record payments. Settings →
  Driver and broker bills can limit approval or payment records to Administrators, and can require
  that the person who approved a bill is not the one who records its payment (off by default).
  Clerks and reviewers do not see bills.
- **When a ticket goes on a bill:** only when its own invoice line is paid in full, tax included, by
  posted receipts. A credit note never counts as payment. Other tickets on the same invoice do not
  matter.
- **One payee per ticket:** drivered work is paid only to the driver assigned on the approved
  ticket, and brokered work only to its broker. The database refuses anything else.
- **Pay periods:** weekly by default, with periods starting on Monday 5 January 2026 and every 7
  days after. Every two weeks, twice a month (1st–15th and 16th–end) and monthly are also offered.
  A ticket joins the open draft of the period in which it became fully paid. There is one open
  draft per payee and period.
- **Amount:** the payee's agreed rate on the work date times the approved quantity, rounded to the
  cent. It is never taken from the customer's price. Finance with the rates permission can set one
  ticket's amount by hand with a reason; the change is audited.
- **GST/HST on bills:** added only when the payee's registration on the work date is recorded as
  registered, at the rate for the province of the work (13% HST in Ontario). Not registered means
  no tax. Unknown status holds the ticket. Drivers are never zero-rated. A broker can be set to
  zero-rated freight only for reviewed interlining, with a written reason.
- **Due dates:** the number of days comes from "Net N" in the payee's payment terms, for example
  "Net 15". Otherwise the default of 14 days in Settings is used. A ticket is due that many days
  after its work date, whether or not the customer has paid. An approved bill is due that many days
  after approval. Tickets due within 7 days are flagged as approaching.
- **Numbers:** DB-1001 for driver bills and BB-1001 for broker bills, given at approval. Drafts have
  no number. The next number can be raised but never set back over numbers already used.
- **Approval** checks again that every ticket is still fully paid and has no open hold, and that
  nobody changed the bill since it was opened. The approved totals and the pay statement PDF are
  then frozen.
- **Payments:** recorded in full only, with the date, method and reference. The app sends no money
  and never changes a customer receipt. A wrong payment record is corrected with a reason; the
  original stays in the history.
- **Losing payment later:** a ticket on a draft is taken off it (an empty draft is closed). An
  approved bill is put on hold and cannot be paid until it is re-approved or cancelled. A bill
  already paid keeps its payment and opens one exception for finance. Nothing is recovered
  automatically.
- **Paid before the customer paid:** recorded against the ticket with a reason and optional
  evidence. The ticket is never proposed for payment again.
- **Supplier invoices** (the driver's or broker's own document) are recorded separately from the
  proposed bill. Differences from the agreed pay are flagged; the bill still pays the agreed rate.
  The same supplier number, or a ticket already on another of their invoices, is refused.
- **Input tax credits:** taken only from a recorded supplier document, never from the proposed
  bill, and whether or not the customer has paid. The evidence needed follows the CRA amount
  thresholds: under $100, $100 to $499.99, and $500 or more. A claim needs a tax reviewer, an open
  GST/HST period and, where the document differs from the agreed pay, a confirmed review. The
  eligible amount is the tax times the business-use percentage. A document is claimed once; a
  supplier credit note reduces the claim once.
- **Claim deadline:** four years after the document date (or the filing due date of its period).
  Confirm this with your accountant, as some businesses have a shorter limit.
- **Before v0.4:** tickets paid before this version have no bill. **Check all again** on the Holds
  tab picks them up.
- **Demo:** older Bluewater and Stonebridge work is invoiced and paid in full by cheque, so the demo
  has draft driver and broker bills, one paid driver bill (DB-1001), two held tickets and the
  broker invoice DEMO-INV-4471 to review. Supplier names, numbers and documents are made up.

## GST/HST returns (v0.5)

These are pilot defaults from the workplan. All can be changed later.

- **Who:** Administrator and Finance see returns. Recording and accepting outside entries and
  reviewing flagged entries need the GST/HST review permission. Approving and locking, and
  recording the filing and payments, need the period close permission. Only an Administrator can
  unlock an approved return, and only before it is filed. Clerks and reviewers see nothing.
- **Regular method only.** The worksheet follows CRA lines 101 to 115 for the regular method. A
  company on the Quick Method, or whose method is not confirmed, cannot approve a return in the
  app and prepares it with its accountant.
- **Line 101** is the sum of the amounts before tax in exact cents, rounded to the nearest dollar
  (half away from zero) only on the line itself. Every other line keeps its cents.
- **Outside entries** are a tax register only. They record other revenue, other input tax credits,
  credits from an earlier period, adjustments, bad debts and recoveries, instalments, rebates and
  self-assessed tax (lines 205 and 405). Each one needs a source reference, a date in the right
  range, an amount, evidence (a file or a note saying where it is) and a tax reviewer's acceptance.
  A reference that matches an invoice or credit note issued in the app, or a supplier invoice
  recorded in the app, is refused so nothing is counted twice. No payment is made from them.
- **CSV import** of outside entries is all or nothing: a file with any error row is refused whole.
  Rows already recorded are skipped, and importing the same file again adds nothing.
- **Reconciling with your books** compares three totals: other sales, the GST/HST on them, and other
  input tax credits. A period cannot be approved until these match, or until someone confirms
  there is nothing outside the app (also for a nil period).
- **Blockers and warnings.** Approval is blocked by: the method, a period that has not ended, an
  earlier period still open with entries, flagged entries without a reviewer's note, unapplied
  money received by the period end whose nature is not decided, outside entries not reconciled or
  waiting for review. These are only warnings, kept with the approved version: earlier empty
  periods still open, reversed advances waiting for a decision (the decision goes in the period
  when it is made), supplier invoices ready to claim or deferred, and approved work not invoiced.
- **Approval** checks that nothing changed since the page was opened, then stores the summary PDF,
  the detail CSV and an evidence index with fingerprints (sha256), and locks the period. From then
  on the database refuses any new sales tax or input tax credit entry in that period (an invoice,
  credit note, advance or credit claim), and any new outside entry.
- **After filing** the approved version can never be unlocked or changed. Later corrections go in
  the period where they happen, linked to the original period. Amending a filed return is done
  with the CRA, outside the app.
- **The filing record** (date, how, CRA confirmation number) can be corrected with a reason; the
  change is kept in the company history. Payments and refunds are recorded in full or in parts,
  and a wrong one is withdrawn with a reason, never deleted.
- **Keeping records:** the app shows "keep records until" as the end of the fiscal year the period
  falls in, plus the number of years in Settings → GST/HST (6 by default, the general CRA rule).
  This is a reminder only. The app deletes nothing.
- **Analysis filters** (customer, truck, job, driver or broker) change only what is shown. The
  return, the files and the approval always use the whole company.
- **Return preparation on or off.** Settings → GST/HST has one switch per company. "Prepare returns
  in this app" (the default) keeps everything above. "File with other software" is for companies
  that prepare and file in QuickBooks Online or elsewhere: the app keeps charging and recording
  HST, and keeps the sales and input tax credit registers, period totals, due dates, the chart and
  the CSV downloads. It hides the worksheet, outside entries, exceptions, approval, the accountant
  package and filing records, and the database refuses new ones. Approved and filed versions made
  before the switch are kept unchanged and stay downloadable. The switch can be turned back at any
  time; nothing is lost either way.
- The reports-only figures are what is recorded in the app (tax charged less input tax credits),
  not a return. They leave out anything recorded only in the other software, and the screen says so.

## Launch (v1.0)

### Fleet comparison

- **Work in the period** selects approved tickets by service date. Money is "as of" a cutoff that
  is never earlier than the end of the period: invoice lines live on the cutoff (issued by then,
  not credited by then), allocations less reversals dated by then, and payments to drivers and
  brokers dated by then. **Money moved in the period** selects by transaction date instead.
- A truck's row shows the unit number it had on the last day of the period, with its other numbers
  listed as "was …". Each ticket keeps the driver, broker and number recorded when it was approved.
- Agreed pay is the bill line, else the ticket's pay obligation, else the pay rate in force on the
  work date. A ticket with no rate yet counts as "without agreed pay", never as $0, and is left out
  of the margin.
- Money columns depend on rights: sales for invoice rights, collections for receipt rights, pay for
  bill rights, margin only with all of them and rate rights. Without any, the report shows tickets
  and quantities only, and the CSV has no money columns.

### Imports

- Each imported row goes through the same function as the form, with a request key made from the
  file's fingerprint and the row number, so importing the same file twice adds nothing twice.
- A name already in the app is shown as "Already in the app" and skipped, never updated. Changes to
  existing records are made in the app.
- References (customer, site, job, payee, unit) are matched by name, code or legal name. An
  ambiguous name is an error, never a guess.

### Opening balances

- The cutover date is the first day the app keeps the records. Every date in the opening file must
  be before it. The cutover date cannot change once opening balances are posted or the company is
  live.
- An opening invoice keeps its original number and date. It is marked as an opening balance, and its
  PDF says it is a record of the previous system's invoice, not a new one. Its tax code is
  "OPENING" and its rate is worked out from the file's net and tax.
- GST/HST marked as already reported is stored on each line as reported before, so the sales
  register never reports it again. Tax not yet reported goes into the open period of the original
  invoice date. If that period is locked, the row is refused: the file must say the tax was
  reported.
- Money paid before cutover becomes one opening receipt per invoice (number `OB-` and the original
  invoice number), dated the day before cutover, applied only to the tickets and amounts the file
  gives. It uses an inactive "Previous system" payment method. Opening receipts are left out of
  "received" on the Overview, because that money came in before the app.
- Unapplied cash becomes a receipt marked as an overpayment, with the reason that it came in before
  cutover and any GST/HST on it was handled in the previous system. It is applied to tickets in the
  app like any other unapplied money.
- For each ticket the file says whether the driver or broker was already paid. If yes, the payment is
  recorded (from the file's amount, or the pay rate) and never proposed again. If no, the ticket's
  pay is held until someone marks the batch checked. Only then can fully paid tickets join a draft
  bill.
- Several tickets for the same truck and day on an old invoice are normal. A ticket with its own
  number is recorded as a separate ticket, with the reason, instead of stopping the import as a
  possible duplicate. A ticket number already approved for the same customer is refused.
- A brokered truck that shares a number with your own truck needs the broker column. A blank broker
  means your own truck.
- The whole file is posted in one transaction, or nothing is. A file is posted once (by its
  SHA-256), and each row once (customer, original invoice and ticket).
- A mid-period start: open tickets come in through this file. Other activity of the same period
  before cutover (other sales, credits) is entered on the return as outside entries, as in v0.5.
  Input tax credits already claimed stay in the previous returns. Credits not yet claimed are
  entered as supplier invoices or outside entries in the period they are claimed.

### Going live

- Going live records who authorized it. It does not switch posting on or off: the app works the same
  before and after, so you can rehearse in the demo company and in your own company before cutover.
- Going live is refused while any required automated check fails or any required sign-off before
  going live is missing. Only one company that is not the demo can be live on this computer.
- Sign-offs are never edited. A later "reopen" with a reason replaces the state and keeps the
  history. "Not needed" also needs a reason.
- The daily reconciliation works out each figure two ways: open invoices by invoice and by line,
  unapplied money by receipt and in total, bills owing by bill and by line, and the period's
  GST/HST from invoices and credit notes and from the register. It needs period-close rights and is
  saved once a day. A difference needs a note.

### Backups, restore, rollback and exports

- A backup is the database dump, the files archive and a SHA-256 file, made together. The restore
  check restores into a scratch database and folder, never the live ones.
- A restore keeps the database it replaces (renamed) and takes a safety backup first, so a restore
  can itself be undone.
- Rollback means running the previous image. Database changes are additive, and the migration step
  of an older version ignores newer migrations it does not know about. A change that cannot be
  undone this way would need a restore instead, and would be called out when it is installed.
- The company data export reads every table with a company column in one consistent snapshot, and
  leaves out sign-in sessions and request logs. It lists people with their roles but no passwords.
  PDFs and attachments are in the backup.
- Export rights: "Anyone who can see a report can download it" (the default, as before v1.0) or
  "Only Administrators download financial files". It applies to fleet, aging, sales tax, GST/HST
  and audit downloads. The company data export is always Administrator-only.

### Monitoring (C02)

- The monitoring check reports counts only: database reachable and fast, every migration applied,
  backup in the last 48 hours, a passing restore check in the last 30 days, and unresolved financial
  exceptions (payable exceptions, receipts waiting for a tax decision, flagged GST/HST entries).
  Holds and overdue invoices are ordinary work and are only listed.
- In AWS, backups are made by RDS and AWS Backup, so the hourly check leaves the backup questions to
  their own alarms.
- `/api/ops/status` is off unless `OPS_TOKEN` (24 characters or more) is set. It answers 503 when
  something needs attention, so a plain uptime monitor can alert.

## Scanning (v1.1)

### Reading

- **(your decision)** Tickets are read by Claude through Anthropic's API, not by Amazon Textract as
  the workplan's section 8 suggested. Two independent readings are compared by the app's own code;
  a third "validator" model was not added, because two blind readings compared in code catch the
  same errors more cheaply and the comparison is testable. Section 8 of the workplan is unchanged.
- **(your decision)** Each file is split into tickets by the reading itself: a PDF can hold many
  tickets, and a page can hold more than one. Each ticket gets its own draft workslip, and its pages
  are attached to that workslip as a PDF. The original file is always kept and linked.
- Model: Claude Opus 5.5 (`claude-opus-5-5`), effort "medium" (`SCAN_EFFORT` changes it). Each
  reading is one API call with a fixed JSON answer format, in which a ticket's fields are a list
  of entries that name their field (a smaller format for Anthropic to compile). Up to 8 pages go in one call
  (`SCAN_PAGES_PER_READ`).
- Server-side refusal fallbacks are on. If Claude's safety checks decline a page, Anthropic retries
  it on another Claude model in the same request. The model that answered is recorded on each
  reading, and its own price is used for the cost estimate.
- Values the two readings disagree on are left blank and flagged. A value only one reading found is
  kept but flagged. A unit written only as "T" is never turned into tonnes or tons.
- Trucks, customers, jobs, sites, drivers and units are matched to the company's own lists by code,
  never created from text. Rates are never read from a ticket.
- Reading again reads the whole file again. Drafts people have already changed are kept as they
  are; only tickets not found before are added.
- Images are converted before reading: HEIC to JPEG, and the long edge reduced to 2,400 pixels. The
  converted copy is kept beside the original. Files up to 40 MB and 60 pages (changeable per company)
  are accepted.

### Queue and worker

- **(your decision)** The queue is a table in PostgreSQL, not Amazon SQS. Jobs are claimed with
  `SKIP LOCKED`, retried after 1 and then 5 minutes, and a job that fails 3 times is marked dead and
  the scan is left to split by hand. A job left running for 30 minutes by a stopped worker goes back
  to the queue. This keeps one database to back up and restore, and works the same on this computer
  and in AWS.
- The scan reader runs as its own process (`worker` in Docker Compose, its own ECS service in
  AWS).

### Each company's own API key (bring your own key)

- **(your decision)** Each company's administrator enters the company's own Anthropic API key in
  Settings → Scanning, and that company's scans are read, and billed, with it. There is no shared key
  on the computer or in AWS. Only administrators (`company.configure`) can add, replace or remove it.
- The key is encrypted (AES-256-GCM, bound to the company) before it is stored in the database. The
  encryption key is outside the database: on this computer a key file in its own Docker volume
  (`haulage_secrets`, created when the first API key is saved); in AWS `APP_SECRETS_KEY` in Secrets
  Manager, set by hand once. So neither the database, its backups nor **Download company data** can
  show a company's API key.
- That encryption key is deliberately not in backups. Restored on the same computer, everything works
  as before. Restored on another computer, Settings → Scanning says the key cannot be read there, new
  scans are split by hand, and the administrator pastes the key again.
- After it is saved, the key is never shown again, only its last 4 characters. The change history
  records who added, replaced or removed it, with those 4 characters only. The web app uses the key
  only once, to ask Anthropic whether it accepts it (looking up the model, which costs nothing); a key
  Anthropic refuses is not saved. If Anthropic cannot be reached, the key is saved as "not checked".
  Only the worker decrypts it, for the scan it is reading.
- AI reading cannot be turned on without a key, and removing the key turns it off. If Anthropic
  refuses the key while a scan is read, the scan is left to split by hand and Settings → Scanning
  shows the key as refused until it is replaced.
- Settings → Scanning and `npm run ops:check` report the worker as stopped when it has not checked
  in for 2 minutes. The check only counts this as a problem while some company has AI reading on.

### Privacy and cost

- **(your decision)** AI reading is off until an Administrator ticks the approval on Settings →
  Scanning. The database itself refuses AI reading without a recorded approval. The approval text
  says what is sent, Anthropic's commercial terms (API data is not used for training) and the
  fallback.
- Costs are estimates in US dollars from each call's token counts and Anthropic's list prices. They
  are not an invoice. A monthly limit stops new readings for the rest of the month; scans are then
  split by hand. Readings already running finish.
- Each reading and its answer are kept with the scan (the Readings panel on the scan page), so what
  the reading suggested can always be compared with what people kept. Uploads, splits, readings and
  attachments are in the change history.

### Duplicates

- **(your decision)** The same file (by SHA-256 fingerprint) uploaded again, or a file already
  attached to a workslip, is caught before anything is stored. The upload asks first and names the
  earlier scan and workslips. **Upload anyway** stores and reads it like any new scan, marked as
  uploaded again on purpose (in the change history too). **Don't upload** stores nothing. Scans held
  back as copies before this change keep their notice and can be read, split by hand or deleted.
- A scanned ticket whose number matches a workslip already in the app is flagged, and its pages can
  be attached to that workslip instead. Tickets on the same sheet are never flagged as duplicates of
  each other.

### Deleting scans

- **(your decision)** People who enter workslips can delete a scan, after a confirmation. The scan,
  its original and converted files and its ticket pages are removed for good.
- A scan is kept while any workslip was made from it or has its pages attached, because those pages
  are the workslip's tax evidence, which section 5 of the workplan says to keep (generally six
  years). Such a scan can be closed instead. Workslips themselves are never deleted.
- A scan being read cannot be deleted until the reading finishes.
- The readings of a deleted scan stay, without what was read, so the month's estimated cost and its
  limit still count them. The change history records the deletion with the file's name,
  fingerprint and page count.
- A later copy of the same file no longer points to the deleted scan. Uploading the file once more
  still asks first if a copy is left.

### Overview and compact tables

- **(your decision)** Tables of tickets use compact 34 px rows: the workslip list, review queue,
  invoice and bill ticket pickers, and the tickets on invoices and bills. This overrides the 48–52 px
  row height in section 9 of the workplan, because long lists of tickets need to fit on one screen.
  The workslip list now shows up to 1,000 tickets, with the status right after the workslip number
  so it stays in view.
- **(your decision)** The Overview leads with revenue for people who can see money, following
  UI-PREVIEW.pdf: invoiced (with and without HST), receipts, open invoices and draft bills, each
  with a 13-week bar sparkline. Clerks see the work counts as before.
- The fleet split (own trucks against brokered) is a thin bar with a labelled list, not a donut.
  Two segments in a ring are harder to compare than two lengths, and the list gives the exact
  figures.
- The invoice ticket picker has a filter box, and "select all shown" selects only the rows the
  filter shows. Ticked rows hidden by the filter stay ticked.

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
