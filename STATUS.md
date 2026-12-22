# Implementation status

**Current target: v0.1 — company setup and manual entry.** Built and checked on 21 December 2026.
Since then, added on request: full use of wide and ultrawide screens, and a company logo.
v0.2 (invoicing) has not started.

Evidence for every row below:

| Check | Result |
| --- | --- |
| Type check (`npm run typecheck`) | Pass |
| Lint (`npm run lint`) | Pass, no warnings |
| Formatting (`npm run format:check`) | Pass |
| Unit and database tests (`npm test`) | 62 pass |
| Production build (`npm run build`) | Pass |
| Browser tests (`npm run e2e`) | 16 pass |
| Docker (`docker compose up -d --build`) | Healthy; sign-in, main pages and a demo attachment checked on port 3000; came back by itself after a computer restart |
| AWS plan (`terraform validate`) | Pass for staging and production; not applied |

Test files:

- `tests/unit/` covers dates, quantities, the GST/HST calendar and roles.
- `tests/integration/` covers database rules, using the `haulage_test` database.
- `tests/e2e/` holds the Playwright browser tests.

## v0.1 workplan items

| ID | What it covers | Main code | Tests | Outstanding |
| --- | --- | --- | --- | --- |
| **F01** | Companies, sign-in, memberships, roles, company switching, change history, private records and files | `db/migrations/0001_foundation.sql`, `src/domain/companies.ts`, `src/domain/users.ts`, `src/server/session.ts`, `src/server/context.ts`, `src/app/api/files/`, `/settings/users`, `/settings/history` | `company-rates-tax.test.ts` "company separation"; e2e "a copied ticket link from another company fails until you switch" | Only accounts that hold the company-creator role can create companies. The demo admin has it (see ASSUMPTIONS.md). |
| **F02** | Settings for company, users, drivers, brokers, customers, trucks, jobs, sites, materials, units and dated rates; contractor identity, GST/HST status and terms; dated truck assignments | `0002_directory_fleet.sql`, `src/domain/directory.ts`, `operations.ts`, `rates.ts`, `fleet.ts`, `/settings/*`, `/drivers`, `/brokers`, `/customers` | `fleet.test.ts` "archiving keeps history…", "renumbering and a driver change leave approved work as it was"; `company-rates-tax.test.ts` "rates are restricted and never reprice past work" | None for v0.1 |
| **F03** | Workslip list, manual form, Save draft, Submit for review, review queue, request correction, reject, approve, withdraw approval, history; no photo needed | `0003_workslips.sql`, `src/domain/workslips.ts`, `/workslips/*`, `src/components/workslip-form.tsx` | `workslips.test.ts` (approval, shifts, duplicates, idempotency, invoice picker); e2e "manual entry to approval" (5 tests) | The invoice picker is a database query only (`listApprovedUnbilled`). Its screen arrives in v0.2. |
| **F04** | Work register with filters and review counts linking to records; CSV export with the same filters | `src/server/register.ts`, `/workslips`, `/api/export/workslips`, Overview | `company-rates-tax.test.ts` "work register filters match the export"; e2e "the work register filters and the export use the same filters" | None |
| **FL01** | Fleet list: My trucks, Brokered trucks, All; search by current or past number; filters; add, edit, archive, reactivate; CSV import with preview and safe replay | `/fleet`, `/settings/fleet` (same page), `/fleet/import`, `src/domain/fleetImport.ts` | `fleet.test.ts` "unit numbers and fleets", "truck CSV import" | None |
| **FL02** | Truck profile with a permanent ID, dated unit numbers and assignments, unassigned gaps, shift choice on two-driver days, payee fixed at approval, reuse of a retired number | `/fleet/[truckId]`, `src/domain/fleet.ts`, `src/domain/truckLookup.ts` | `fleet.test.ts`; `workslips.test.ts` "shifts on one truck in a day" | None |
| **FL03** | Manual lookup: choose a truck by unit, date and broker; start a ticket from a truck; attach an existing photo or PDF | `src/domain/truckLookup.ts`, `/api/trucks/options`, `/api/trucks/resolve`, `/workslips/new?truckId=` | `fleet.test.ts` "looking up 07 in one broker's fleet never returns our own 07"; e2e brokered ticket on unit 13 | No image recognition, as planned |
| **FL04** (v0.1 part) | Truck link from every ticket; profile tabs for Workslips, Assignments, Unit numbers and Documents | `/fleet/[truckId]` | Covered through the fleet tests | Tabs for invoices, collections and bills arrive with v0.2–v0.4 |
| **T01** | Settings → GST/HST: names, program account, registration dates, fiscal year, filing frequency history, reporting periods with separate filing and payment dates, method, province, dated rate schedule, reviewer; contractor registration records | `0004_gst_hst_setup.sql`, `src/domain/tax.ts`, `src/lib/taxCalendar.ts`, `/settings/gst-hst`, `/gst-hst`, driver and broker pages | Unit "GST/HST calendar"; `company-rates-tax.test.ts` "GST/HST reporting periods" | Rules for calculating tax start in v0.2 |
| **Reports (§5, v0.1)** | Quantities by unit, review backlog, duplicate decisions, tax setup summary, missing-setup report | `src/domain/reports.ts`, `/reports` | Register and export tests | None |
| **C01** | Local app and PostgreSQL, container build, automated tests, AWS staging plan | `docker-compose.yml`, `Dockerfile`, `.github/workflows/`, `infra/terraform/` | The checks listed above; `terraform fmt` and `terraform validate` pass for staging and production (Terraform 1.17.3, run in its Docker image) | The plan has never been applied: nothing exists in AWS. Applying it needs your AWS account and your go-ahead. |
| **UI01** | Shell, navigation groups, company switcher, slash-key search, Light/Dark/System, fields, status badges, sortable tables, totals, empty and permission states | `src/app/globals.css`, `src/components/*`, `src/app/(app)/layout.tsx` | `tests/e2e/appearance.spec.ts` (see the next list) | See the next list |

| **Company logo** (added on request) | Administrators upload a main logo and an optional Dark-theme version; the menu shows the logo of the company in use | `0005_company_logo.sql`, `src/domain/companies.ts`, `/api/logo/[fileId]`, Settings → Company details | `logo.test.ts` (7 tests: file type and size, permissions, other companies, history kept); demo reset with a logo; e2e `logo.spec.ts` (menu, Dark theme, narrow menu, accessibility, removal) | Invoices will use the logo once invoicing arrives in v0.2 |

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
- The "collapsible total bar" applies to the financial screens in v0.2–v0.4.

## Not in v0.1 (by plan)

- Invoices, receipts, driver and broker bills, and tax calculation. These are v0.2–v0.5. Billing is
  hidden from the navigation until then.
- Restoring from a backup (v1.0, L04). The backup command already saves the database and the
  attachments.
- AI, OCR, a mobile app and driver accounts. None are in v1.0 at all.
