# Coding agent instructions for the haulage app

Read [WORKPLAN.md](WORKPLAN.md) in full before editing. Keep these two files together at the repository root. The workplan defines the business rules, version scope, examples and release checks. This file tells you how to implement them.

**Revision 4 · 21 December 2026**  
**Target v1.0 only.** Build the manual business cycle first, including [Fleet Settings](WORKPLAN.md#fleet-settings-and-truck-history), [Ontario GST/HST](WORKPLAN.md#ontario-gsthst), [company launch](WORKPLAN.md#7-release-checklist) and the [AWS plan](WORKPLAN.md#8-technology-and-deployment).

**Design contract** · Read [section 9 of the workplan](WORKPLAN.md#9-interface-design) and inspect [UI-PREVIEW.pdf](UI-PREVIEW.pdf) if present. The written design specification is complete on its own. The PDF is a static reference with demonstration data. Do not embed its pages as the application.

## Mission

Build and test a working application. Start with the first unfinished milestone and continue through **v1.0** unless the user sets a narrower target. Deliver executable code, migrations, tests and run instructions. A plan, mockup or disconnected set of screens is insufficient. Do not build v1.1 or later features unless requested. Keep the original planning documents intact unless asked to revise them.

If the workplan is missing, request it by name. Follow the user's latest explicit decisions. Document remaining assumptions in the repository. Use the pilot defaults for reversible choices. Do not change the following rules to simplify an implementation.

1. Each approved ticket has exactly one assignment. Drivered means one company driver and no broker. Brokered means one broker and no driver. Enforce it per ticket using the truck assignment for the work date. A job or invoice can mix both.
2. Every application of receipt money is at ticket level. Keep any unused balance as unapplied cash. A ticket enters a bill draft only when its own issued charge is fully covered by posted customer payments. A partly paid invoice can contain fully paid tickets. An unapplied receipt, AI result, or manually edited invoice status cannot trigger a bill.
3. Never draft for both payee types, duplicate an obligation, expose one company's pricing to another, or trigger a real payment. A brokered ticket may have a driver's name visible on the paper. That name cannot create a driver assignment.
4. Office approval is required before invoicing. Financial posting and bill approval require explicit authorized actions. Drivers are independent contractors operating company trucks. They require payee records and bills. They do not require user accounts.
5. Report GST/HST from tax events. Draft bills from full ticket coverage. Evaluate input tax credits from actual supplier charges and evidence. Keep all three independent.
6. Exclude AI, OCR, camera workflows, model providers, scan queues, mobile clients, driver invites and driver self-service from v1.0 code, infrastructure and acceptance tests. Office staff can attach existing evidence files without processing them.

## Begin in the repository

- Read local instructions and inspect the repository, existing routes, data model, migrations, package manager, tests and uncommitted work. Preserve unrelated changes. Reuse a suitable existing stack. The DTA page is a reference for business vocabulary, with no dependency on its server or assets.
- For an empty repository, use strict TypeScript, React with Next.js App Router, Node.js LTS, PostgreSQL, versioned SQL migrations, and a private object store. Prefer Node.js 26 LTS if compatible at implementation time. Pin a supported release of each dependency. Use a maintained authentication library, runtime schema validation, a decimal arithmetic library, a PDF renderer, unit tests and Playwright. Pin compatible versions and commit a lockfile.
- Provide a local setup with an isolated database, private development storage and repeatable synthetic fixtures. Supply an example environment file without secrets, setup and reset instructions for disposable test data, and commands to run the app. Never use real customer data in tests.
- Create or update a short implementation status file mapping each workplan ID to relevant code, tests, outstanding work and evidence. Start coding immediately after the inspection. If resuming, rerun affected tests before marking a milestone complete.

## Implement in this order

Each step includes UI, access checks, validation, persistence, failure handling, tests and documentation. Build its Reports and Settings features from workplan section 5 in the same step. Avoid visible placeholders for future modules.

| Target | Workplan reference | Deliver and demonstrate |
| --- | --- | --- |
| v0.1 | Sections 2, 5 and 8 · F01–F04, FL01–FL04, T01, C01 | Set up the Ontario company, tax calendar, permissions, customers, independent drivers, brokers and trucks. Approve one manual ticket of each type. |
| v0.2 | Sections 3 and 5 · I01–I04, T02, T03, T05 | Issue a mixed-truck PDF invoice with HST and support full credit and replacement. Prove the unpaid invoice appears in the sales tax register. |
| v0.3 | Sections 3 and 5 · R01–R04, T03, T05 | Allocate receipts across tickets, print receipts and statements, handle prepayments, partial coverage and reversals. |
| v0.4 | Sections 4 and 5 · B01–B05, T02, T04, T05 | Build separate drafts for drivers and brokers. Capture real supplier invoices, ITC evidence and external settlements independently. Run eligibility reconciliation for earlier receipts. |
| v0.5 | Section 5 · T05–T07 | Reconcile sales, purchases and external records. Export regular-method GST/HST working papers, approve and lock a period. |
| v1.0 | Sections 5, 7 and 8 · FL04, T07, L01–L05, C02 | Demonstrate cutover, fleet reconciliation, opening balances, deployment readiness, recovery and a complete office-only billing and reporting cycle. |

If the user requests a narrower target, deliver it with unfinished prerequisites. Do not start section 6 or C03 by default. Keep vendor management, banking, payroll, QuickBooks and the broker network outside the MVP. Preserve the limited tax-only import needed to close a reporting period.

## Interface implementation contract

Deliver UI01–UI06 at the matching financial milestones in workplan section 9. Include physical screen checks throughout the build. Do not postpone dark mode until launch.

1. **UI01 · Foundation.** Build a shared application shell, navigation, company selector, search, segmented appearance switch, accessible fields, status indicators, sortable tables, totals, empty states and confirmation dialogs. Use one set of React components and semantic CSS custom properties for both themes. Define the section 9 palette centrally with light and dark selectors. Use #0084DD for the light accent and #0069B4 for white-text actions. Reserve greens and warm colours for meaningful data and statuses.
2. **Theme persistence.** Store light, dark or system in the signed-in user's preferences. Apply the choice before first paint using the server preference or a synchronized local setting. Keep the resolved mode separate from the saved choice. Listen for OS changes in System mode only. Set the browser colour scheme for native controls. Never remount forms or discard state when toggling. Ignore screen theme for printing.
3. **UI02–UI04 · Financial entry.** Reuse a keyboard-friendly table, a persistent totals panel and a review step across invoice, receipt and bill pages. Use controlled decimal inputs and the same calculation rules as the server. Recheck balances when posting. Announce validation failures and direct focus to the first invalid field. On stale balances, show affected tickets for review without losing unaffected entries. Keep Review, Post, Approve and Record settlement distinct.
4. **UI05–UI06 · Reporting.** Build accessible charts with labelled scales, focusable values, a second series marker and a tabular alternative. Use real query results. Show the period definition for each total. Every financial figure links to the matching authorized records. Hide unavailable cards until the corresponding module ships. Use the visual reference for spacing, hierarchy and layout. Never hardcode the sample fleet, company name or financial values.
5. **Acceptance.** Add Playwright screenshots and interaction tests in both themes at 1440, 1024, 768 and 390 px. Test System mode with both OS preferences, reload persistence and switching while editing an allocation. Run keyboard, contrast, focus, reduced-motion, 200% zoom and overflow checks. Verify the receipt example from section 9, including the $356 remaining broker balance, and confirm that print output stays light. Check loading, empty, error, held, unauthorized and locked-period views. Keep design fixtures separate from production data.

## Fleet implementation contract

- **FL01.** Build /settings/fleet with My trucks and Brokered trucks, searchable rows, Add truck, CSV preview and import, edit, archive and reactivate. Use a stable company-scoped truck ID. Store date ranges for unit number aliases and assignments. Disallow overlapping active unit numbers within the company's own fleet and within the same broker's fleet. Allow different brokers to use the same unit number. Audit changes and use a unique import key for each file and row.
- **FL02.** Build /fleet/[truckId] and link it from the list, ticket and each financial line. Store service timestamps and effective assignment intervals with inclusive start and exclusive end. Reject overlapping assignments. A date-only slip with multiple possible shifts needs explicit review. Preserve historical display values and payee on the approved revision. Never reuse a retired truck ID or delete its tickets.
- **FL03.** Use one authorized truck lookup for manual entry and office review. Resolve broker, company, unit alias and service date before suggesting a match. Ambiguous results require office action. Handle a driver changing trucks mid-day. Test that entering outside unit 07 never picks owned unit 07 automatically.
- **FL04.** Add profile tabs incrementally as specified in the workplan. Join financial facts through the approved ticket's immutable truck ID. Aggregate net allocations per issued ticket line and payables per obligation before joining them to work. Group invoice and settlement figures by their constituent lines. Do not copy an entire document total to each truck. Unapplied cash has no truck. Include only finance data permitted to the caller. Require the same scope on exports and drill-downs.
- Use separate filters for work date, transaction date and as-of cutoff. Label each total. Verify the comparison export reconciles to truck profiles and company totals for the same population, including archived trucks. Do not build maintenance, GPS, fuel, odometer, expense or document renewal modules.

## AWS implementation contract

Implement C01 and C02 of section 8. Commit local Docker Compose setup, a web image, Terraform, GitHub Actions and a runbook. Run locally with development-only identity and file storage substitutes. Do not require an AWS account for local tests.

1. **C01.** Plan staging and production separately. Route HTTPS through an Application Load Balancer to Next.js on ECS Fargate. Use private RDS PostgreSQL, private S3 for evidence and PDFs, Cognito IDs mapped to local memberships, separate workload roles and Secrets Manager. Use Canadian storage and backup locations by default. Verify the actual storage, replication and recovery configuration. Limit database connections and run migrations once per release.
2. **C02.** Test with Vitest, PostgreSQL, Playwright, a production build and Terraform validation. Prepare a reviewed plan, ECR images and short-lived CI credentials. Monitor errors, database health, unresolved financial exceptions and backup status. Test recovery of filed tax snapshots and cross-linked documents. Record monthly cost assumptions. No scan worker, Textract or SQS dependency.
3. Implement only AWS resources for this scope. Keep the Azure map in the runbook. Do not provision paid resources, upload real records, issue real payments, submit tax returns or deploy production without authorization. Identify unverified checks in the handoff.

## Data and transaction design

Use company-scoped identifiers, foreign keys that enforce company ownership, stable record IDs and optimistic revision checks for human edits. Preserve issued values and immutable event history. Keep these logical boundaries even if the existing schema uses different names.

| Area | Records and invariants |
| --- | --- |
| Membership | Company, user, membership, permission. Derive company and actor from authenticated membership. Contractor records do not confer access. |
| Operations | Customer, job, truck, truck assignment history, driver, broker, workslip and revision. Prevent overlapping truck assignments. Reject a mismatched payee when approving. |
| Evidence | Private original, ticket attachment, review decisions, supplier documents, duplicate links and supporting files. Record uploader separately from payee. |
| Pricing | Effective-dated customer and payee agreements, approved pricing snapshots, units, taxes, currency and override reasons. Store independent customer and payee amounts. |
| Receivables | Invoice, issued ticket line, receipt, allocation, linked reversal. One live reservation or issued line per workslip. Enforce unique company document numbers. Derive balances from posted entries. |
| Payables | One durable obligation per company and ticket in v1, bill, bill line, hold, exception and settlement. Permit only one active or settled claim for that obligation. Retain withdrawn history. |
| GST/HST | Dated registration, rule versions, reporting periods, immutable sales and purchase tax events, evidence, claims, credit notes, external entries, approvals and locked worksheet versions. |
| Audit | Actor, company, operation, timestamp, record ID, revision, reason and permitted change details. Deduplicate writes by company, operation and request key. |

Use separate statuses for submission review, invoice lifecycle, receipt coverage and payable lifecycle. For example, a workslip can be approved, invoiced, fully collected and still have a blocked payable. Display the reason and next allowed action. Do not overwrite these facts with a single status field.

### Required posting behavior

Use a database transaction for each financial command. For v1, reconcile affected obligations in the same transaction as allocation changes. Keep external calls outside transactions. A background consistency check can flag discrepancies for review.

1. Authorize the actor and validate the request key and body. Return the original result for an identical retry. Reject reuse of the same key with different data.
2. Lock the receipt and affected lines and obligations in a consistent order. Reload current values. Check company, customer, currency, issued status, available receipt funds and remaining ticket balances. Validate the entire batch before writing.
3. Append the receipt, allocations or linked reversal entries as appropriate. Recompute net coverage for each affected workslip. A single cent short is still partial. Require positive gross and exact coverage. Never calculate posted money with binary floating point.
4. If the ticket is unpaid or partially paid, apply the reversal table in workplan section 4 on loss of coverage, then stop draft processing for that ticket. If already settled, preserve the settlement, route discrepancies to finance and skip the draft. If fully covered with unresolved terms, create a visible hold and skip the draft. Only for a fully covered, eligible, unsettled ticket, create or reuse its obligation and add it once to the appropriate open draft. Never add to an approved bill.
5. Persist the audit trail and durable result, then commit. Roll back all changes on failure. Recheck coverage, holds and uniqueness under lock when approving or recording settlement. Trigger the same eligibility checks on authorized hold resolution. Do not rely on a page refresh or a nightly job to create drafts.

### GST/HST implementation contract

Treat workplan T01–T07 and its [Ontario release tests](WORKPLAN.md#ontario-release-tests) as required. Check the linked CRA guidance at implementation. Support the regular method for an Ontario registrant. Make the actual method and reporting dates mandatory before live posting. No automatic assumption that every supplier is registered or every broker invoice is zero-rated.

- **T01–T02.** Store explicit tax codes for ordinary Ontario 13%, reviewed qualifying zero-rated freight, documented exemption, confirmed non-registrant purchases and pending review. Store tax side, location, classification evidence and effective dates. Block unresolved or unsupported tax decisions at the affected posting or claim. Determine rate independently on each side.
- **T03.** Snapshot issuer identity and registration, buyer, dated tax code, tax base, rate, amount and gross on issue. For each taxable portion store the trigger, tax date, reporting period and source. Evaluate earlier payment and statutory due events. Prevent duplicate tax with a unique source-event key and a cumulative recognized amount check. A receipt against an already recognized line changes cash coverage only. Test the receipt and invoice arriving in either order, and concurrently. Render a PDF meeting the complete workplan checklist.
- **T04.** Separate supplier invoice header and lines from proposed bills. Model many-to-many document-to-ticket links, allocating each amount once. Keep supplier invoice uniqueness company- and supplier-scoped. Store evidence and deferred, eligible and claimed ITC amounts. Record registration checks, business-use share, deadline and claim period. Lock claims against concurrent use. Eligibility must never depend on the customer's receipt date. Show missing documents without inventing tax.
- **T05.** Store linked credit notes and replacement invoices with their own numbers. Reconcile allocations and prior payee settlements before replacement. Exclude cancelled lines from payment eligibility. Preserve prior claims, tax effects and filed records. Require documented review before bad-debt, recovery or backdated adjustments.
- **T06–T07.** Produce transaction-level registers and the section 5 worksheet. Use distinct service, invoice, tax, receipt, supplier, claim, settlement and filing dates. Calculate with exact amounts and present CRA rounding separately. Reconcile external entries to the source books. Forbid duplicate imports, filtered filings and silent reopenings. Persist a versioned evidence index and totals on close. Export PDF and CSV, then record external filing and remittance separately. Never label a preview as filed or certified.

### Office access and launch

- Validate attachment size and actual type. Authorize private files on every read and export. Keep sensitive contents out of logs. Apply retention and holds to records and source files. Never delete tax evidence when archiving a truck, customer or payee.
- Separate operational review, billing, collection, bill approval, tax review, period close and company configuration permissions. Enforce on the server, all exports and underlying documents. Allow explicit combined roles and audit every change.
- Build a company launch checklist with L01–L05 status, import preview and reconciliation differences, opening-balance cutover date, document sequences, prior reporting flags, pilot evidence, sign-off and rollback instructions. Preserve opening ticket balances without reissuing tax or triggering duplicate payables. Scope the first production activation to one company.

## Test the business before declaring completion

Use unit tests for calculations, integration tests against PostgreSQL for locks and constraints, and browser tests for workflows. Make the examples in sections 4 and 5 repeatable fixtures. Run the tax-neutral arithmetic examples as synthetic calculation tests only. Include taxable end-to-end coverage. Include at least these scenarios.

| Test | Expected result |
| --- | --- |
| Truck 07 and 08 share a $900 invoice | $550 applied as $500 and $50 leaves $0 and $350 open. Only 07 is eligible. The fleet rollup is $900 billed, $550 collected and $350 open. |
| Truck renumbered, driver changed, previous number reused | Past tickets, cash and payee history remain on the correct truck. Archive and restore preserve them. |
| Two broker fleets share a unit number, CSV replay, shift boundary | No cross-match, duplicate truck or ambiguous automatic approval. |
| No AI credentials, worker, phone app or driver accounts | The full launch cycle succeeds. No AI endpoint is invoked. |
| 20 trucks, 12 drivered and 8 brokered | Intermediate counts of 10 driver lines and 6 broker lines, then 12 and 8. No crossover. Repeat with two brokers. |
| $850 then $375 against $1,200 | $25 unapplied, $630 open broker draft and $180 driver draft. Reversing $100 before approval drops the broker draft to $350. Reapplying restores $630 once. |
| Tax-inclusive charge of $113 | $112.99 creates no draft. The final cent creates one draft at the payee's terms. A rate edit cannot change history. |
| Same manual entry retried or entered by another clerk | Retry returns the original. A likely duplicate goes to review without a second billable record. |
| Brokered ticket with a company driver assigned | Reject approval. Accept the broker alone with no driver account. |
| Concurrent invoice issue, duplicate receipt, competing allocations, approval racing reversal | One valid outcome, no over-application, duplicate bills, stale approval or partial transaction. |
| Allocation moved after approval or after settlement | Correct hold or exception, original history preserved and no duplicate entitlement. |
| Another company or unauthorized office user tries a direct record URL, download or export | Access denied without leaking data. |
| Reports after split receipts, reversal and restoration | Ticket, invoice, receipt, unpaid balance and bill totals reconcile. Counts and quantities are not multiplied by joins. |

### Required release demonstration

1. Run an Ontario company through onboarding. Use 12 company trucks with independent drivers and 8 brokered trucks. Demonstrate ticket, truck and company totals with no driver login.
2. Run the section 5 March and April example. Assert March line 103 is $130, eligible line 106 is $78 and net tax is $52. The April $600 receipt leaves $530 unpaid with no draft. The final $530 produces one draft and no second tax event or ITC.
3. Test the separate zero-rated purchase case, gravel-pit shipper case, taxable advance, returned payment, single-cent shortfall, missing supplier evidence, document thresholds, prior claims and wrong-method block.
4. Produce an external-entry reconciliation, a refund example, an explicit nil period and a linked post-filing correction. Verify the locked export survives a restore and that reimporting a previously reported invoice does not restate tax.
5. Deliver a launch readiness summary that separates automated passes from business review, accountant validation, external filing and actual deployment. Stop at v1.0.

## Finish each increment

Run migrations on an empty database and an upgraded fixture, formatting, static checks, relevant tests and a production build. Exercise the new workflow in a browser where possible. Fix failures and rerun. Document exact commands, results, remaining limitations, screenshots if useful and the next unfinished workplan ID. Keep progressing through the target version without routine approval pauses.

Provide a runnable local demo and a concise completion report distinguishing tested functionality, simulated services and outstanding field checks. Do not claim cloud, tax or pilot validation that did not happen. Stop short of production deployment, live accounting writes, real payments and use of real driver documents unless explicitly authorized. If credentials or samples are missing, finish all independent work and specify only the missing verification.
