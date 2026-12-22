# Implementation status

**Current target: v0.3 — receipts and ticket allocation.** Built and checked on 21 December 2026.
v0.4 (driver and broker bills) has not started.

v0.1 (company setup and manual entry) and v0.2 (invoicing) were finished on 21 December 2026. Added
on request after v0.1: full use of wide and ultrawide screens, and a company logo.

Evidence for every row below, as of v0.3:

| Check | Result |
| --- | --- |
| Type check (`npm run typecheck`) | Pass |
| Lint (`npm run lint`) | Pass, no warnings |
| Formatting (`npm run format:check`) | Pass |
| Unit and database tests (`npm test`) | 130 pass |
| Production build (`npm run build`) | Pass |
| Browser tests (`npm run e2e`) | 28 pass |
| Docker (`docker compose up -d --build`) | Backup taken first. Database change 0007 applied by itself. Healthy; sign-in and the receipt pages checked on port 3000. Your own company's records were compared before and after, and are unchanged. Both companies received the standard payment methods and receipt numbering. |
| AWS plan (`terraform validate`) | Pass for staging and production; not applied |

Test files:

- `tests/unit/` covers dates, quantities, money and HST rounding, the GST/HST calendar and roles.
- `tests/integration/` covers database rules, using the `haulage_test` database.
- `tests/e2e/` holds the Playwright browser tests.

## v0.3 workplan items

| ID | What it covers | Main code | Tests | Outstanding |
| --- | --- | --- | --- | --- |
| **Release gate** | The section 9 example: a $1,000 EFT pays $565, $96 on the broker ticket and $339; the broker ticket keeps $356 open; nothing is left unapplied | `src/domain/receipts.ts` `postReceipt`; e2e fixture `scripts/e2e-fixtures.ts` | e2e "record a $1,000 EFT ticket by ticket, then move money between tickets"; `receipts.test.ts` "worked example: $850 then $375 against $1,200" | None |
| **R01** | Record customer, date, amount (CAD), method, reference and an optional remittance file; repeated references and same-day same-amount payments need a reason; search the customer's open tickets by invoice, workslip, ticket or truck; each ticket shows total, open, amount to apply and remaining; Fill selected; review before posting; never spreads money by itself | `0007_receipts.sql`, `previewReceipt`, `postReceipt`, `src/components/receipt-entry.tsx`, `/receipts/new` | "lists each open ticket…", "previews receipt A without saving anything", "asks for a reason before posting a repeated payment reference", "rejects amounts above the receipt, future dates and bad input"; e2e search keeps hidden amounts | Only CAD. No cross-currency receipts, as planned. |
| **R02** | One receipt over many tickets and invoices, and several receipts on one ticket; each allocation points at the exact issued line; unapplied money per customer with a queue to apply it later; balances locked and checked again at posting | `receipt_allocation` (database check against over-application), `applyReceipt`, `/receipts?view=unapplied`, `/receipts/[id]/apply` | "lets only one of two competing receipts pay the same $1,130 ticket", "returns the original receipt when the same request is retried", "refuses to change, delete or over-apply money directly in the database", "trucks 07 and 08 share a $900 invoice", "$112.99 and then the final cent" | Bills do not exist yet (v0.4), so no ticket becomes eligible for a bill. |
| **R03** | Preview before reversing or moving; partial or full reversal back to the receipt's unapplied money, with user, reason, effective date and time; move as one step; reverse a whole receipt; history kept | `reverseAllocation`, `moveAllocation`, `reverseReceipt`, `src/components/allocation-actions.tsx` | "reverses $100 of B…", "applies the $100 again…", "moves money from one ticket to another in one step", "does not move more than remains, and rolls back completely…", "reverses a whole receipt…"; e2e move | The preview shows tickets and invoices. Bills and payees join it in v0.4. |
| **R04** | Numbered customer receipt PDF (RC-1001 onward) with date, amount, method, reference, tickets paid and unapplied money; every change adds a new stored version; printable statement of invoices, credit notes, payments and balances; aging by due date on any date | `receipt_document`, `src/server/receiptDocuments.ts`, `src/domain/collections.ts`, `/customers/[id]/statement`, `/reports?tab=receipts`, `/api/export/aging` | "keeps every receipt PDF version…", "ages open invoices by due date and nets off unapplied money", "uses only money applied and reversed by the chosen date", "prints a statement whose closing balance matches the aging"; e2e PDF and statement download | None |
| **T03** (v0.3 part) | A receipt never adds HST for invoiced work; unapplied money needs a decision (advance, deposit or overpayment); an advance reports HST when received and takes it off again when it pays an invoice; returning an advance asks a tax reviewer whether to cancel the HST | `classifyUnapplied`, `decideReversedAdvance`, `sales_tax_event` (receipt events), `/gst-hst/sales-tax` | "creates no GST/HST from any receipt…", "records $130 HST in the invoice month and none from either payment", "a $113 taxable advance…" (4 tests), "records no tax for a deposit held under review" | Blocking the period close on undecided money arrives with the return (v0.5). Until then **Receipts → Needs a decision** lists them. |
| **T05** (v0.3 part) | Crediting an invoice with money applied asks to return that money to its receipts first; a credit never counts as a payment | `creditInvoice` (`return_money`), `returnInvoiceMoney` | "refuses to credit a paid invoice until the money is returned to its receipts" | Bad debts arrive with the return (v0.5) |
| **FL04** (v0.3 part) | Truck page → Collections tab: invoiced, collected and open per ticket with paid, partly paid and unpaid counts; the Collected figure on the truck page is real; each workslip shows its customer payment | `truckCollections`, `ticketCollection`, `/fleet/[truckId]?tab=collections` | "trucks 07 and 08 share a $900 invoice (FL04)"; e2e axe scan of the Collections tab | Bills arrive in v0.4 |
| **Reports (§5, v0.3)** | Receipts, allocation history, unapplied money, customer balances and aging by due date (CSV); Overview shows money received this month, open invoices and unapplied money; search finds receipts by number or reference | `src/components/receipt-reports.tsx`, `/reports?tab=receipts`, `src/domain/search.ts` | Aging and statement tests above; e2e axe scan | None |
| **Settings (§5, v0.3)** | Receipt prefix and next number; payment methods (add, rename, turn off); who may reverse or move posted money | `/settings/receipts`, `updateReceiptSettings`, `savePaymentMethod` | "lets Finance reverse unless Settings → Receipts limits it to Administrators", "does not let the receipt numbering go back over used numbers" | None |
| **UI03** | Record receipt: customer, date, method, reference and amount above a grid grouped by invoice; each ticket, truck, open amount, editable amount and remaining balance; a summary kept in view with received, applied, unapplied and affected tickets; Review receipt, then Post receipt | `src/components/receipt-entry.tsx`, `/receipts/new`, `src/app/globals.css` (v0.3 block) | `receipts.spec.ts`: full flow, theme switch keeps typed amounts, clerk denied, axe scan on 12 pages in both themes, screenshots at 4 widths | Same open checks as UI01 (200% zoom, keyboard walk-through). On phones the truck and remaining columns are hidden to keep the amount boxes on screen. |
| **Access** | Administrator and Finance record and correct receipts; Settings → Receipts can limit corrections to Administrators; other companies' receipts are never shown | `receipt.post`, `receipt.reverse` permissions, `reversal_policy` | "keeps receipts away from office clerks and other companies"; e2e "a clerk has no access to receipts" | None |

## v0.2 workplan items

| ID | What it covers | Main code | Tests | Outstanding |
| --- | --- | --- | --- | --- |
| **Release gate** | A $1,000 taxable Ontario ticket bills $1,130 and records $130 HST when the invoice is issued, before any payment | `src/domain/invoices.ts` `issueInvoice` | `invoices.test.ts` "bills $1,130 and records $130 HST when issued, before any payment" | None |
| **I01** | Choose the customer; filter approved, unbilled tickets by service dates, job, truck, and driver or broker; tick one or many with a running total; open evidence in a new tab; reserve them for one draft; Remove and Discard release them; the holder and time of a reservation are shown | `0006_invoicing.sql` (one live line per ticket), `billableTickets`, `addTicketsToDraft`, `src/components/ticket-picker.tsx`, `/invoices/new`, `/invoices/[id]` | `invoices.test.ts` "picking tickets" and "reservations" (concurrent drafts, holder and release, another customer's ticket); e2e "a ticket reserved on one draft cannot be added to another" | None |
| **I02** | One line per ticket with its approved revision, service details, customer rate, quantity, tax rule, net, HST and gross; price override with a reason; preview PDF; company invoice number assigned at issue; frozen lines; terms and due date; PDF with ticket references and no pay rates | `issueInvoice`, `setLinePrice`, `src/server/documents.ts`, `/invoices/[id]/review`, `/api/invoices/[id]/pdf` | "missing price and override", "puts tickets from company and broker trucks on one invoice", "keeps issued amounts and the stored PDF when the rate changes later", "uses the customer's payment terms"; e2e full flow | Partial credits and line-by-line corrections are not in v1 (full credit and replace only, as planned) |
| **I03** | A change to a draft invalidates its review; a ticket on a draft or issued invoice cannot be reopened; an issued invoice is corrected by a linked credit note and replacement, keeping the old number | `updateDraftDetails` (revision), `reopenBlock`, `creditInvoice`, `createReplacementDraft` | "refuses to issue a draft that changed after it was reviewed", "blocks reopening a ticket", "credits in full once…", "the database refuses to change or delete issued records" | Since v0.3, money applied to the invoice must be returned to its receipts before a credit (see T05 under v0.3). Bills are checked from v0.4. |
| **I04** | Numbered PDF stored as an exact copy for reprint; download; record delivery date, method and recipient | `stored_file` + `storedDocument`, `recordDelivery`, `/api/invoices/[id]/pdf?download=1` | "keeps … the stored PDF" (same SHA-256 after a rate change); e2e download and delivery | The app does not send email itself. You download the PDF and send it. |
| **T02** (v0.2 part) | Tax decision per line: place of supply from the drop-off site's province, then pickup, then Ontario; customer rule (standard HST, zero-rated freight, exempt, needs review) with reason and evidence; out-of-province work held for review | `decideTax`, `src/domain/billingSettings.ts`, customer page → Sales tax, site province | "sends customers waiting for tax review, and out-of-province work, to review", "issues zero-rated freight only with a documented, reviewed rule" | Only Ontario HST is calculated. Other provinces are flagged for review, not taxed. |
| **T03** (v0.2 part) | Every required field on the invoice; exact decimals; HST rounded per line and reconciled to the totals; tax-exclusive by default; tax recorded when the invoice is issued | `src/lib/money.ts`, `src/server/documents.ts`, `sales_tax_event` | `money.test.ts` (9 tests); release gate | None. Tax on money paid before the invoice was added in v0.3 (see T03 under v0.3). |
| **T05** (v0.2 part) | Full credit note showing its type, supplier and GST/HST number, buyer, date, original invoice, reason, net and tax adjustment; tax reversed in the credit note's own period; never applied twice | `creditInvoice`, credit note PDF, `/api/credit-notes/[id]/pdf` | "credits in full once, reverses the tax…", "an issue retried with the same request adds no second number or tax" | Allocation reversals were added in v0.3. Bad debts arrive with the return (v0.5). |
| **FL04** (v0.2 part) | Truck page → Invoices tab: approved unbilled work, tickets on drafts, issued net, HST and gross for that truck, with links to each invoice | `truckInvoices`, `/fleet/[truckId]?tab=invoices` | `invoices.spec.ts` axe scan in both themes and screenshots at 4 widths (`truck-invoices-*.png`) | "Collected" was filled in v0.3 (see FL04 under v0.3) |
| **Reports (§5, v0.2)** | Invoiced by month; approved work not yet invoiced, by customer; invoice list totals; sales tax register by reporting period with CSV export | `src/domain/billingReports.ts`, `/reports?tab=invoicing`, `/invoices`, `/gst-hst/sales-tax`, `/api/export/sales-tax` | "shows the invoice in the sales tax register for its period" | None |
| **Settings (§5, v0.2)** | Invoice and credit note prefixes and next numbers, default terms, invoice note; customer terms and tax rule; site province; logo on invoices | `/settings/invoicing`, `/customers/[id]`, `/settings/sites` | "uses the customer's payment terms"; "explains each missing setting and does not issue" | None |
| **UI02** | Invoice builder: filters and tickets on the left; count, net, HST and total kept visible on the right; preview; a separate Review page with a distinct Issue invoice confirmation; reasons shown for reserved and incomplete tickets | `/invoices/[id]`, `/invoices/[id]/review`, `src/app/globals.css` (`.builder`) | `invoices.spec.ts`: full flow, reserved ticket, clerk denied, axe scan on 10 invoicing pages in both themes, screenshots at 4 widths, wide-screen layout | Same open checks as UI01 (200% zoom, keyboard walk-through) |
| **Access** | Only Administrator and Finance see invoices; other companies' invoices are never shown | `invoice.manage` permission | "hides invoices from other companies and from clerks"; e2e "a clerk has no access to invoices" | None |

## v0.1 workplan items

| ID | What it covers | Main code | Tests | Outstanding |
| --- | --- | --- | --- | --- |
| **F01** | Companies, sign-in, memberships, roles, company switching, change history, private records and files | `db/migrations/0001_foundation.sql`, `src/domain/companies.ts`, `src/domain/users.ts`, `src/server/session.ts`, `src/server/context.ts`, `src/app/api/files/`, `/settings/users`, `/settings/history` | `company-rates-tax.test.ts` "company separation"; e2e "a copied ticket link from another company fails until you switch" | Only accounts that hold the company-creator role can create companies. The demo admin has it (see ASSUMPTIONS.md). |
| **F02** | Settings for company, users, drivers, brokers, customers, trucks, jobs, sites, materials, units and dated rates; contractor identity, GST/HST status and terms; dated truck assignments | `0002_directory_fleet.sql`, `src/domain/directory.ts`, `operations.ts`, `rates.ts`, `fleet.ts`, `/settings/*`, `/drivers`, `/brokers`, `/customers` | `fleet.test.ts` "archiving keeps history…", "renumbering and a driver change leave approved work as it was"; `company-rates-tax.test.ts` "rates are restricted and never reprice past work" | None for v0.1 |
| **F03** | Workslip list, manual form, Save draft, Submit for review, review queue, request correction, reject, approve, withdraw approval, history; no photo needed | `0003_workslips.sql`, `src/domain/workslips.ts`, `/workslips/*`, `src/components/workslip-form.tsx` | `workslips.test.ts` (approval, shifts, duplicates, idempotency, invoice picker); e2e "manual entry to approval" (5 tests) | None. The invoice picker screen was added in v0.2 (I01). |
| **F04** | Work register with filters and review counts linking to records; CSV export with the same filters | `src/server/register.ts`, `/workslips`, `/api/export/workslips`, Overview | `company-rates-tax.test.ts` "work register filters match the export"; e2e "the work register filters and the export use the same filters" | None |
| **FL01** | Fleet list: My trucks, Brokered trucks, All; search by current or past number; filters; add, edit, archive, reactivate; CSV import with preview and safe replay | `/fleet`, `/settings/fleet` (same page), `/fleet/import`, `src/domain/fleetImport.ts` | `fleet.test.ts` "unit numbers and fleets", "truck CSV import" | None |
| **FL02** | Truck profile with a permanent ID, dated unit numbers and assignments, unassigned gaps, shift choice on two-driver days, payee fixed at approval, reuse of a retired number | `/fleet/[truckId]`, `src/domain/fleet.ts`, `src/domain/truckLookup.ts` | `fleet.test.ts`; `workslips.test.ts` "shifts on one truck in a day" | None |
| **FL03** | Manual lookup: choose a truck by unit, date and broker; start a ticket from a truck; attach an existing photo or PDF | `src/domain/truckLookup.ts`, `/api/trucks/options`, `/api/trucks/resolve`, `/workslips/new?truckId=` | `fleet.test.ts` "looking up 07 in one broker's fleet never returns our own 07"; e2e brokered ticket on unit 13 | No image recognition, as planned |
| **FL04** (v0.1 part) | Truck link from every ticket; profile tabs for Workslips, Assignments, Unit numbers and Documents | `/fleet/[truckId]` | Covered through the fleet tests | Invoices tab added in v0.2, Collections tab in v0.3. Bills arrive in v0.4. |
| **T01** | Settings → GST/HST: names, program account, registration dates, fiscal year, filing frequency history, reporting periods with separate filing and payment dates, method, province, dated rate schedule, reviewer; contractor registration records | `0004_gst_hst_setup.sql`, `src/domain/tax.ts`, `src/lib/taxCalendar.ts`, `/settings/gst-hst`, `/gst-hst`, driver and broker pages | Unit "GST/HST calendar"; `company-rates-tax.test.ts` "GST/HST reporting periods" | Tax calculation was added in v0.2 (see T02 and T03 below) |
| **Reports (§5, v0.1)** | Quantities by unit, review backlog, duplicate decisions, tax setup summary, missing-setup report | `src/domain/reports.ts`, `/reports` | Register and export tests | None |
| **C01** | Local app and PostgreSQL, container build, automated tests, AWS staging plan | `docker-compose.yml`, `Dockerfile`, `.github/workflows/`, `infra/terraform/` | The checks listed above; `terraform fmt` and `terraform validate` pass for staging and production (Terraform 1.17.3, run in its Docker image) | The plan has never been applied: nothing exists in AWS. Applying it needs your AWS account and your go-ahead. |
| **UI01** | Shell, navigation groups, company switcher, slash-key search, Light/Dark/System, fields, status badges, sortable tables, totals, empty and permission states | `src/app/globals.css`, `src/components/*`, `src/app/(app)/layout.tsx` | `tests/e2e/appearance.spec.ts` (see the next list) | See the next list |

| **Company logo** (added on request) | Administrators upload a main logo and an optional Dark-theme version; the menu shows the logo of the company in use | `0005_company_logo.sql`, `src/domain/companies.ts`, `/api/logo/[fileId]`, Settings → Company details | `logo.test.ts` (7 tests: file type and size, permissions, other companies, history kept); demo reset with a logo; e2e `logo.spec.ts` (menu, Dark theme, narrow menu, accessibility, removal) | None. Invoices and credit notes print the logo since v0.2. |

What `appearance.spec.ts` checks:

- dark mode persists after reload;
- System mode follows the operating system in both directions;
- unsaved input survives a theme change;
- print output is light;
- the axe WCAG 2.2 AA scan passes in both themes;
- screenshots at 1440, 1024, 768 and 390 px in both themes;
- wide and ultrawide screens (1920×1080, 2560×1080, 3440×1440) use the full width, and the workslip form places its sections side by side from 2200 px.

What UI01 still needs:

- Checks for 200% zoom, reduced motion and a full keyboard walk-through have not been run yet. The styles support reduced motion, and focus rings are visible, but neither is tested.
- The invoice builder (v0.2) and the receipt screen (v0.3) keep their totals in a panel that stays in view. Bills (v0.4) still need theirs.

## Not in v0.3 (by plan)

- Driver and broker bills (v0.4), and the GST/HST return worksheet and period close (v0.5).
- Bad debts, refunds paid back to a customer, and receipts in other currencies.
- Sending email from the app. Invoices, receipts and statements are downloaded and sent by you.
- Restoring from a backup (v1.0, L04). The backup command already saves the database and the
  attachments.
- AI, OCR, a mobile app and driver accounts. None are in v1.0 at all.
