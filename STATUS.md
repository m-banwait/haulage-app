# Implementation status

**Current target: v0.2 — invoicing.** Built and checked on 21 December 2026. v0.3 (receipts) has
not started.

v0.1 (company setup and manual entry) was finished on 21 December 2026. Added on request after it:
full use of wide and ultrawide screens, and a company logo.

Evidence for every row below, as of v0.2:

| Check | Result |
| --- | --- |
| Type check (`npm run typecheck`) | Pass |
| Lint (`npm run lint`) | Pass, no warnings |
| Formatting (`npm run format:check`) | Pass |
| Unit and database tests (`npm test`) | 92 pass |
| Production build (`npm run build`) | Pass |
| Browser tests (`npm run e2e`) | 23 pass |
| Docker (`docker compose up -d --build`) | Backup taken first. Database change 0006 applied by itself. Healthy; sign-in and the invoicing pages checked on port 3000. Your own company's records were compared before and after, and are unchanged. |
| AWS plan (`terraform validate`) | Pass for staging and production; not applied |

Test files:

- `tests/unit/` covers dates, quantities, money and HST rounding, the GST/HST calendar and roles.
- `tests/integration/` covers database rules, using the `haulage_test` database.
- `tests/e2e/` holds the Playwright browser tests.

## v0.2 workplan items

| ID | What it covers | Main code | Tests | Outstanding |
| --- | --- | --- | --- | --- |
| **Release gate** | A $1,000 taxable Ontario ticket bills $1,130 and records $130 HST when the invoice is issued, before any payment | `src/domain/invoices.ts` `issueInvoice` | `invoices.test.ts` "bills $1,130 and records $130 HST when issued, before any payment" | None |
| **I01** | Choose the customer; filter approved, unbilled tickets by service dates, job, truck, and driver or broker; tick one or many with a running total; open evidence in a new tab; reserve them for one draft; Remove and Discard release them; the holder and time of a reservation are shown | `0006_invoicing.sql` (one live line per ticket), `billableTickets`, `addTicketsToDraft`, `src/components/ticket-picker.tsx`, `/invoices/new`, `/invoices/[id]` | `invoices.test.ts` "picking tickets" and "reservations" (concurrent drafts, holder and release, another customer's ticket); e2e "a ticket reserved on one draft cannot be added to another" | None |
| **I02** | One line per ticket with its approved revision, service details, customer rate, quantity, tax rule, net, HST and gross; price override with a reason; preview PDF; company invoice number assigned at issue; frozen lines; terms and due date; PDF with ticket references and no pay rates | `issueInvoice`, `setLinePrice`, `src/server/documents.ts`, `/invoices/[id]/review`, `/api/invoices/[id]/pdf` | "missing price and override", "puts tickets from company and broker trucks on one invoice", "keeps issued amounts and the stored PDF when the rate changes later", "uses the customer's payment terms"; e2e full flow | Partial credits and line-by-line corrections are not in v1 (full credit and replace only, as planned) |
| **I03** | A change to a draft invalidates its review; a ticket on a draft or issued invoice cannot be reopened; an issued invoice is corrected by a linked credit note and replacement, keeping the old number | `updateDraftDetails` (revision), `reopenBlock`, `creditInvoice`, `createReplacementDraft` | "refuses to issue a draft that changed after it was reviewed", "blocks reopening a ticket", "credits in full once…", "the database refuses to change or delete issued records" | Receipts and bills do not exist yet, so there is nothing to resolve before a credit. v0.3 and v0.4 add those checks. |
| **I04** | Numbered PDF stored as an exact copy for reprint; download; record delivery date, method and recipient | `stored_file` + `storedDocument`, `recordDelivery`, `/api/invoices/[id]/pdf?download=1` | "keeps … the stored PDF" (same SHA-256 after a rate change); e2e download and delivery | The app does not send email itself. You download the PDF and send it. |
| **T02** (v0.2 part) | Tax decision per line: place of supply from the drop-off site's province, then pickup, then Ontario; customer rule (standard HST, zero-rated freight, exempt, needs review) with reason and evidence; out-of-province work held for review | `decideTax`, `src/domain/billingSettings.ts`, customer page → Sales tax, site province | "sends customers waiting for tax review, and out-of-province work, to review", "issues zero-rated freight only with a documented, reviewed rule" | Only Ontario HST is calculated. Other provinces are flagged for review, not taxed. |
| **T03** (v0.2 part) | Every required field on the invoice; exact decimals; HST rounded per line and reconciled to the totals; tax-exclusive by default; tax recorded when the invoice is issued | `src/lib/money.ts`, `src/server/documents.ts`, `sales_tax_event` | `money.test.ts` (9 tests); release gate | Recognition of tax on receipts arrives in v0.3 for cash-method filers |
| **T05** (v0.2 part) | Full credit note showing its type, supplier and GST/HST number, buyer, date, original invoice, reason, net and tax adjustment; tax reversed in the credit note's own period; never applied twice | `creditInvoice`, credit note PDF, `/api/credit-notes/[id]/pdf` | "credits in full once, reverses the tax…", "an issue retried with the same request adds no second number or tax" | Bad debts and allocation reversals arrive with receipts and the return (v0.3, v0.5) |
| **FL04** (v0.2 part) | Truck page → Invoices tab: approved unbilled work, tickets on drafts, issued net, HST and gross for that truck, with links to each invoice | `truckInvoices`, `/fleet/[truckId]?tab=invoices` | `invoices.spec.ts` axe scan in both themes and screenshots at 4 widths (`truck-invoices-*.png`) | "Collected" stays empty until receipts exist (v0.3) |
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
| **FL04** (v0.1 part) | Truck link from every ticket; profile tabs for Workslips, Assignments, Unit numbers and Documents | `/fleet/[truckId]` | Covered through the fleet tests | Invoices tab added in v0.2. Collections and bills arrive with v0.3–v0.4. |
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
- The invoice builder keeps its totals in a panel that stays in view (v0.2). Receipts and bills (v0.3–v0.4) still need theirs.

## Not in v0.2 (by plan)

- Receipts (v0.3), driver and broker bills (v0.4), and the GST/HST return worksheet (v0.5). The
  invoice list shows no "paid" status until receipts exist.
- Sending email from the app. Invoices are downloaded and sent by you; the app records the delivery.
- Restoring from a backup (v1.0, L04). The backup command already saves the database and the
  attachments.
- AI, OCR, a mobile app and driver accounts. None are in v1.0 at all.
