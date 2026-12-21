# Haulage workslips, invoicing and payables

**Product workplan · Revision 4 · 21 December 2026**  
Companion instructions for implementation are in [BUILD.md](BUILD.md).

**Launch goal** · An Ontario GST/HST-registered company can run a billing cycle using manual workslips, collect and allocate customer receipts, approve driver and broker bills, record outgoing payments, and prepare its GST/HST working papers. Independent contractors are the only drivers in scope. The first release works without AI or driver logins.

**Design reference** · [Interface requirements and themes](#9-interface-design) · [Four-screen visual preview](UI-PREVIEW.pdf)

## 1. The first release

From a truck profile, office staff can review every job for that unit and follow the money down to the individual ticket. An office user should be able to answer four questions from one workslip. What work was done? Where is the original ticket? How much has the customer paid for it? Which driver or broker bill includes it?

A **workslip** (also called a **ticket**) is the smallest unit of work the customer can pay for separately. An **invoice** groups those tickets. A **receipt** records incoming money. An **allocation** identifies exactly which ticket that money paid for. A **draft bill** proposes what the company owes a specific payee, at that payee's own rate. Staff approve the bill and can record an external payment separately.

**Confirmed business rules**

- Each truck has one assignment for the work being recorded. A **drivered** truck belongs to your fleet and its ticket belongs to one company driver. A **brokered** truck comes from another company and its ticket belongs only to one broker. Both kinds of truck can work on the same job and customer invoice.
- A ticket qualifies for a draft bill only when the customer has paid that specific ticket in full. Partial payments accumulate against it. Other tickets on the invoice can remain unpaid.

**Release boundary.** v0.x milestones are internal test builds. v1.0 is the first production launch. In this document, company driver means an independent contractor operating one of your trucks. Driver records, pay agreements and bills are required for launch. Driver self-service, camera capture and AI arrive after launch. Payments are recorded against transactions settled externally. The MVP does not move funds, submit a tax return or run payroll.

### Find a workflow

[Fleet](#fleet-settings-and-truck-history) · [Invoicing and receipts](#3-from-approved-work-to-customer-payment) · [Draft bills](#4-from-customer-payment-to-a-draft-bill) · [Ontario GST/HST](#ontario-gsthst) · [Company launch](#7-release-checklist) · [Later releases](#6-later-releases-and-decisions-to-make-now) · [AWS](#8-technology-and-deployment)

### Release map

| Version | Deliverable | Depends on | Acceptance gate |
| --- | --- | --- | --- |
| v0.1 | Company and tax setup, fleet, contractor and broker records, manual tickets, review and approvals | Sample contracts and tickets | Approve one of each assignment type with no driver login or image |
| v0.2 | Select workslips, issue invoices, capture HST, print PDFs, correct errors | Approved tickets and dated tax rules | A $1,000 taxable Ontario ticket bills $1,130 and records $130 tax before collection |
| v0.3 | Receipts, remittance, ticket allocations, partial payments, reversals and statements | Issued lines and customer balances | Only tickets fully covered by cash are eligible. A receipt never reposts invoice HST. |
| v0.4 | Driver and broker bills, contractor documents, input tax credit review and external settlements | Coverage, pay agreements and verified tax treatment | Separate payouts and tax claims reconcile, even when a supplier invoice arrives before the customer pays |
| v0.5 | Reports, GST/HST worksheet, period close, export, audit and corrections | Sales, receipts, purchases, adjustments and external bookkeeping totals | Reproduce a tax period including an unpaid sale and a documented input tax credit |
| **v1.0** | **Company onboarding, opening balances, AWS launch, backup and support** | All prior financial and tax tests | One company completes the rehearsal and can operate manually end to end |
| v1.1 | Office image scanning and AI-assisted review | Live manual process, sample documents and privacy approval | Extraction failures leave the v1.0 workflow usable |
| v1.2 | Driver app, offline capture, corrections and office submission | Reviewed extraction and driver identity | Retried submission creates one office record |
| v1.3 | Bulk remittances, extended adjustments and settlement options | Core correction history | No duplicate obligations or tax entries |
| v2.0 | Broker network | Company isolation and local ticket history | Both companies reuse work details privately |
| v3.0 | Vendors and QuickBooks | Agreed accounting ownership | No duplicated posting |
| v3.1 | Optional banking and reconciliation | Stable accounting integration | No duplicate money or bills from bank matching |

**Critical path.** Demonstrate one manual ticket through every completed stage before expanding that stage. Tax setup begins at v0.1. Capture tax with the actual financial events from v0.2 onward. The v0.5 worksheet reads those events. Leave extraction and mobile infrastructure out of the v1.0 deployment.

## 2. From paper to approved work

### v0.1 · Company setup and manual entry

| ID | Work package | Acceptance check |
| --- | --- | --- |
| F01 | Create companies, sign-in, membership, roles, company selection and a change history. Give each company private records and files. | A user belonging to two companies switches explicitly. A copied ticket URL from the other company fails in the current context. |
| F02 | Build Settings for company details, users, drivers, brokers, customers, trucks, projects, sites, materials, units and effective-dated rates. Capture contractor identity, tax status and terms without creating a mobile login. Give every truck a drivered or brokered assignment effective for the work date. | Deactivating a truck preserves its history. Changing future truck assignments leaves past work intact. |
| F03 | Build the workslip list, manual form, save draft, review queue, correction request, rejection, approval and detail history. Allow entry without a photo. | A reviewer sees the author, changes and duplicate warnings. Only approved tickets enter the invoice picker. |
| F04 | Add a filterable work register and review counts with links to source records. | Date, job, customer, truck, driver, broker and status filters return the same records in the list and export. |

**Entry fields.** Capture company, source, ticket issuer and number, service date, customer, project or job reference, truck, assignment type, driver or broker, pickup and drop-off, material, quantity, unit and notes. Store start, end and breaks for timed work where supplied. Require a ticket reference, service date, customer, truck, valid assignment, billing basis and positive measured quantity before approval. For a drivered assignment require driver ID and leave broker ID empty. For a brokered assignment require broker ID and leave driver ID empty. Enforce this on the server and in the database for completed records. An incomplete entry can wait for review. Never allow both IDs. Allow an audited internal reference when the paper has no number.

**Units.** Support hours, weight with an explicit unit, and load count. Keep the written value and normalized value. A time crossing midnight needs an explicit end date. Flag a mismatch between written hours and elapsed time after breaks. Never guess whether a weight means tonnes or tons. One separately payable ticket gets one record. If a sheet contains several tickets, let the reviewer create separate drafts linked to the same source.

**Separate operations and money.** Copy the truck’s assignment and its sole payee onto the approved workslip. Use a company-scoped truck reference or broker fleet number for an outside truck. Do not create external driver accounts to complete a brokered ticket. Keep customer prices and payee agreements in restricted records linked to it. Record the applicable agreement version for the service date. A missing rate should not block capture. Block issuing an invoice with a missing customer rate and show unresolved pay rates in the payables queue. A change to master rates must never silently reprice past work.

### Fleet Settings and truck history

**FL01 · Settings → Fleet, v0.1.** Open on **My trucks**. Give office staff a separate **Brokered trucks** view and a combined search. Show unit number, plate, description, current driver or broker, active status, last work date and a link to the truck profile. Support search by current or previous number and filters by driver, broker and status. Allow authorized users to add one truck, import a CSV with a duplicate preview and row errors, edit, archive or reactivate. An import replay cannot create duplicates. Archived units remain searchable for historical work.

**FL02 · Truck profile, v0.1.** Assign a permanent internal ID. Require a unit number and ownership type. Allow optional licence plate, VIN, make, model, year and notes. Keep a dated assignment history with effective start and end times. Allow a truck to be unassigned between jobs. Require a single valid assignment when approving work. If two drivers use one truck in a day, select the shift using service time or require a reviewer to resolve it. Preserve the recorded number and payee on approved tickets. A replacement truck using a retired unit number has its own history.

**FL03 · Manual lookup, v0.1.** Choose a truck from the fleet or start a ticket on its profile. Match the unit, service date and broker where applicable. Two brokers may each own unit 07. Resolve conflicts before approval. Optionally attach an existing photo or PDF as evidence. No image recognition runs at launch.

**FL04 · Profile tabs and reports, v0.1–v1.0.** Provide a direct link to the truck from every authorized ticket, invoice line, receipt allocation and bill line. The truck page stays useful even if a driver changes or an invoice has 20 trucks. Introduce tabs only as their source records become available.

| First available | Truck profile | What the office can inspect |
| --- | --- | --- |
| v0.1 | Overview, assignments and work | Job history, driver or broker by service date, customer, site, ticket, status, hours, tonnes and loads in separate columns |
| v0.1 | Evidence | Optional source attachments, corrections, review status and ticket references |
| v0.2 | Invoices | Approved unbilled work, issued net sales, tax and gross charges attributable to this unit |
| v0.3 | Collections | Applied receipts, reversals and outstanding balances by ticket, with links to the customer remittance |
| v0.4 | Driver or broker costs | Agreed cost, waiting, held, drafted, approved and settled lines, and estimated gross margin for authorized users |
| v1.0 | Fleet comparison | One row per truck, filters, subtotals, export and drill-down to source records. Reconcile company totals against the same selection of tickets. |

**Measurement rules.** Default to tickets worked in the selected service period, showing their financial position through a clearly displayed cutoff. Provide a separate activity view for payments received or settlements recorded during a period. Label the date basis on screen and in CSV. A later payment updates the original truck's collection history, even if another driver now uses it. Keep unallocated customer cash separate until assigned. Show estimated margin on invoiced tickets as net sales less agreed net driver or broker cost, excluding taxes. Use each obligation once regardless of its subsequent bill status. Missing costs must be visible. This measure excludes overhead, fuel and repairs.

**Truck-level acceptance test.** Put trucks 07 and 08 on one invoice for $500 and $400 respectively, in a tax-neutral arithmetic test. Apply $500 to 07 and $50 to 08. Truck 07 shows $500 collected and $0 open. Truck 08 shows $50 collected and $350 open. Only 07 qualifies for a draft. Change 07's driver, renumber the truck and settle the original bill. Its earlier work still shows the original driver and number. Filter to the earlier service month and confirm that the settlement is visible as of its posting date. An office user with no finance permission cannot access the totals through the profile or export.

**Scope boundary.** Fleet tracking in the first release covers work and financial history. Fuel, repairs, document renewals, odometer readings, location tracking and telematics are outside this release.

**Manual duplicate check.** Compare issuer, reference, service date, truck and job within the company, including archived tickets. Present possible matches to the reviewer, allow linking an attachment, and require a reason to keep a distinct ticket. A resubmitted form must return the existing result.

## 3. From approved work to customer payment

### v0.2 · Invoicing

**I01 — Pick workslips.** Choose the customer, filter approved unbilled tickets by job, service dates, driver or truck and select one or many. Show ticket number, quantity, unit, rate, tax and line total. Open any attached evidence without losing the selection. Reserve selected tickets for that draft and provide an explicit release action on removal or cancellation. Show who holds a reservation.

**I02 — Price and issue.** Use one invoice line per ticket for v1. Each line records the approved revision, service details, customer rate, quantity, tax rule, net, tax and gross amounts. Permit an authorized override with a reason before issue. Preview, assign a unique company invoice number, freeze the lines, record terms and due date, and produce a printable PDF with ticket references. Keep internal pay rates and originals off customer invoices. A customer can receive multiple invoices but one ticket can have only one active invoice line.

**I03 — Correct safely.** Editing a draft invalidates its preview. Reopening an approved ticket requires removing it from any invoice draft first. For an issued invoice, follow T05 for linked credit and replacement. Resolve affected allocations and bills before replacing it. Preserve the old invoice number and link a replacement to it. Never rewrite a posted ticket to change history.

**I04 — Issue and deliver.** Apply T01–T03 below. Generate a numbered PDF and record its delivery date, method and recipient. Allow staff to download and deliver it externally. Preserve an exact copy for later reprint.

**Exit test.** Two clerks select the same ticket concurrently. Only one can reserve it. Reject a different customer's ticket. Changing a rate tomorrow leaves today's issued PDF and amounts unchanged.

### v0.3 · Receipts and ticket allocation

**R01 — Receive money.** Record customer, currency, received date, amount, method, payment reference and optional remittance attachment. Flag repeated references. Let staff search across that customer's outstanding invoices by invoice or ticket number. Show each ticket's original total, previously applied amount, balance, amount to apply and resulting balance. Include a clear option to fill the selected balances and preview the result. Never silently distribute money across an invoice.

**R02 — Post allocations.** Support one receipt across many tickets and invoices and several receipts against one ticket. Each allocation references the receipt and the exact issued line for the ticket. Allow a customer-specific unapplied balance if remittance is unclear or payment exceeds the selected work. Provide a queue to apply it later. Posting a receipt alone cannot make a ticket eligible for a bill.

**R03 — Correct and reconcile.** Show a preview of affected invoices, tickets and bills before moving or reversing money. Record the user, reason, timestamp and original entries. Reversing an allocation returns money to that receipt's unapplied balance. Reversing a receipt unwinds allocations and cancels the corresponding funds. Moving money is an atomic reversal and new allocation. Preserve history and re-evaluate all affected payees.

**R04 — Give a receipt.** Generate a numbered, reprintable customer receipt showing date, amount, method, reference, invoice and ticket allocations and unapplied amount. Preserve the issued receipt and link later corrections. Provide a printable statement of invoices, credits, payments and balances. A receipt confirms money received. It does not create another sale. Route ambiguous payments through T03 before closing the reporting period.

| Balance | Definition in v1 |
| --- | --- |
| Net receipt | Recorded amount less receipt reversals |
| Applied to ticket | Sum of posted allocations less their reversals on its active issued line |
| Ticket open | Active line gross including tax less applied money. Exclude fully credited and replaced lines. |
| Invoice open | Sum of its ticket balances |
| Unapplied cash | Net receipt less its net allocations |
| Customer position | Show total open invoices and unapplied cash separately, with a net figure alongside |

Use integer currency minor units for posted amounts and fixed precision decimals for rates and quantities. Choose the company's currency and rounding rule before issue. For the pilot, round each line net to the currency precision, then calculate and round its tax, then sum lines. No cross-customer or cross-currency allocations. No negative balances, over-allocation or double reversal. Lock and recheck balances at posting. Invoice status follows the underlying balances. A fully paid ticket on a partly paid invoice must be recognizable immediately.

## 4. From customer payment to a draft bill

### v0.4 · Driver and broker bills

**Full payment per ticket and one payee per ticket are confirmed.** Use the approved tax treatment in section 5. Confirm pricing, grouping and settlement defaults during the pilot.

| Decision | v1 working rule | Why it matters |
| --- | --- | --- |
| When to draft | The individual ticket must be fully paid, including tax, by posted allocations. Partials appear in a waiting list. | A different unpaid ticket on that invoice has no effect. |
| Who gets the bill | Drivered work goes only to its driver. Brokered work goes only to its broker. | A ticket can never create both bill types. |
| How much | Apply the agreed payee rate to the approved quantity, or use an agreed flat ticket amount, plus applicable tax supported by the payee’s documents. | Customer price and customer tax do not determine the payee amount. |
| How to group | Add eligible tickets to an open draft for the same company, payee type, payee, currency and pay period. | One receipt may create several bills. Later eligible tickets can join an existing draft. |
| Who releases payment | An authorized person approves a draft and separately records an external settlement. | No payment is transmitted by the first release. |

**B01 — Determine eligibility.** After any allocation, reversal or correction, recompute the affected tickets. For each fully covered positive line, resolve its payee and frozen pay terms. If details are missing, the ticket is disputed, or the payee is ambiguous, show a hold with a reason and owner. Allow authorized resolution and retry without re-entering the receipt. Keep an open list of unpaid and partly covered work by driver and broker, including age and independent due dates. Flag approaching or overdue obligations for review regardless of collection. Draft timing is a workflow choice and does not determine contractual due dates.

**B02 — Build the drafts.** Provide separate Driver bills and Broker bills views. For each draft line show ticket reference, work date, truck, assigned driver or broker, job, quantity, unit, pay rate, tax and proposed amount. Authorized finance staff can open the supporting customer allocations and original image. Include totals, hold or release, and an approval preview. A payee-facing PDF excludes customer rates, receipts and margins. Never reuse a customer invoice total as a bill amount.

**B03 — Approve and settle.** Recheck eligibility and totals at approval. Freeze the approved bill and record approver and time. Record a full external settlement with date, method and reference in v1. Keep draft, approved, held and paid amounts distinct. If a payment was recorded incorrectly, post a linked correction with reason. Restrict edits to master pay terms and audit overrides. Recording a settlement does not change the customer receipt.

**B04 — Handle reversals.** Keep one obligation identity for each workslip and agreed payee component across retries, invoice replacements and reapplications. In v1 there is one component per ticket. Preserve cancelled lines for history. Never let a second process reserve the same amount.

| When the ticket loses eligibility | Required outcome |
| --- | --- |
| Draft still open | Withdraw the affected line with a reason, refresh totals and close an empty draft. Requalification can restore it once. |
| Approved, still unpaid | Place the bill on hold and block settlement. Require review and documented cancellation or reapproval after resolution. |
| Already paid | Keep payment history intact and open a linked exception for finance. Never automatically recover cash or generate a second payable. |
| Replayed event, same balance | No additional draft lines, settlements or exceptions. |

**B05 — Supplier documents and early settlement.** Accept the actual contractor or broker invoice and its tax evidence at any time under T04. Link it to one or more tickets and reconcile it with the eventual draft by ticket. Flag price or tax differences. Avoid booking the same purchase twice. If an obligation was settled externally before full customer payment, record that fact against the obligation with authorization and evidence. When the ticket qualifies, show it as previously settled and never propose paying it again.

### Fleet acceptance test

Create one test job with 20 trucks and one workslip per truck. Assign company trucks 01–12 to 12 distinct drivers and outside trucks 13–20 to one broker. Invoice all 20 together.

- Pay the first 10 drivered and first 6 brokered tickets in full. Part-pay truck 19 and leave the remaining three unpaid. Expect 10 driver draft lines and 6 broker draft lines, with truck 19 still waiting.
- Finish paying every ticket in the same pay period. Expect 12 driver draft lines across 12 drivers and 8 lines on one broker draft, assuming drafts remain open. Check the 20 unique ticket IDs against the invoice. No brokered ticket may appear in a driver bill.
- Repeat with the 8 outside trucks split between two brokers. Each broker sees only their own truck references on their statement. Try setting both payees, neither payee and a driver on a brokered ticket. Approval must fail in each case.

### Worked acceptance example

These arithmetic fixtures isolate allocations. They are not tax classifications for Ontario work. Use section 5 for taxable launch tests. All three tickets belong to the same customer. The two brokered loads use two outside trucks from the same broker. Neither has a company driver assignment.

| Invoice | Ticket | Work | Customer charge | Payee terms | Proposed bill |
| --- | --- | --- | ---: | --- | ---: |
| 1001 | T01 | 10 tonnes | $500 | North Broker at $35 per tonne | $350 |
| 1001 | T02 | 8 tonnes | $400 | North Broker at $35 per tonne | $280 |
| 1002 | T03 | 3 hours | $300 | Company driver at $60 per hour | $180 |

1. Receipt A is **$850**. Staff apply $500 to T01, $50 to T02 and $300 to T03. Invoice 1001 has $350 open. Invoice 1002 is paid. North Broker gets a $350 draft for T01. The driver gets a $180 draft for T03. T02 is waiting.
2. Receipt B is **$375**. Staff apply $350 to T02. The remaining $25 is unapplied. Both invoices are paid. North Broker's open draft now totals $630, assuming the same pay period. The driver draft stays at $180.
3. Reverse $100 of B's allocation before approval. T02 reopens for $100. Receipt B has $125 unapplied. North Broker's draft returns to $350. Applying that $100 again restores exactly one T02 line.
4. Repeat step 3 after settling the broker bill in a fresh test. The paid $630 stays on record and finance sees an exception. Restoring coverage must not create another $280 bill.

## 5. Reports and settings

Build these as real pages alongside each feature. The v1.0 release brings them together with shared filters, export permissions and links to underlying records.

| First available | Reports | Settings |
| --- | --- | --- |
| v0.1 | Truck profiles, work register, quantities by unit, review backlog and duplicate decisions | Company, currency, timezone, people, access roles, Fleet Settings, sites, jobs, units and rate history |
| v0.1 | Tax configuration and missing setup report | GST/HST account, method, effective dates, reporting periods and contractor profiles |
| v0.2 | Approved unbilled tickets, invoiced work and invoice totals | Invoice numbering, terms, branding, customer tax rules and rate overrides |
| v0.3 | Receipts, allocation history, unapplied cash, customer balances and aging by due date | Payment methods, posting rights and reversal permissions |
| v0.4 | Waiting, eligible, held, drafted, approved and paid tickets by payee, exception list and restricted gross margin | Pay periods, payee terms, approval rights and settlement permissions |
| v0.5 | GST/HST worksheet, transaction detail, eligible and deferred credits, reconciliation, close and accountant package | Filing calendar, tax reviewer, period locks and retention |
| v1.0 | Fleet comparison and reconciliation across tickets, invoices, receipts and bills, plus audit history | Backup status, restore procedure, export rights and configuration history |

Distinguish service, issue, receipt and settlement dates. Show the active date basis and company timezone. Keep tonnes, hours and loads separate. Aging uses balances as of the selected date, including reversals effective by that date. Define estimated gross margin as customer net less agreed payee net, excluding taxes. Mark missing costs as unknown and show how many tickets are excluded. Reconcile amounts before joining one-to-many allocations to avoid counting a line twice. Exports must follow the same filters and authorization as the screen.

### Ontario GST/HST

**Launch scope.** Registered Ontario company, Ontario-only operations, independent contractors, CAD. Use the regular GST/HST method as the proposed baseline. Verify the company's actual method before posting. If it uses the Quick Method, disable regular-method results for that company and resolve the calculation difference before launch. Do not guess filing frequency. Support preparation and reconciliation. Filing and payment happen outside the app.

**T01 · Settings → GST/HST, v0.1.** Store legal and business names, GST/HST program account, registration effective dates, fiscal year, CRA reporting periods, monthly, quarterly or annual frequency, distinct filing and payment deadlines, method, province, dated rate schedule and reviewer. Use calendar dates in Ontario local time. Prevent gaps or overlaps in active periods. Record independent contractor and broker legal names, registration status and effective dates, account number if applicable, verification date, transaction date checked and evidence. A company registration does not establish a contractor's status.

**T02 · Classify each side separately, v0.2 and v0.4.** Start with a 13% HST code for ordinary taxable Ontario work. Store a tax classification, place of supply, rate, effective rule version, reason and evidence for each sale and purchase. Require origin, destination, service type and carrier role where relevant. For domestic freight check the destination. Flag out-of-scope provinces, international moves, mixed supplies and uncertain cases for tax review. Never select the rate from the truck, payer address or broker label alone.

| Situation | Treatment to implement |
| --- | --- |
| Ordinary taxable Ontario freight sold to the shipper | Apply 13% HST and show it separately. |
| Qualifying interlining between carriers in a continuous freight movement | Allow a reviewed zero-rated freight code. Capture the movement reference, carrier roles, responsible invoicing carrier, contract and supporting freight documents. Review each direction separately. |
| Contractor owns the gravel and hires a dump truck to deliver it to a construction site | Where that contractor is the shipper and the operator is the only carrier, interlining does not apply. Test ordinary Ontario tax treatment. |
| Independent driver operates the company's truck without taking responsibility for carriage | Review as a driver service. Do not automatically use the interlining code. Verify applicable supplier registration and actual tax charged. |
| No supplier tax charged | Distinguish confirmed non-registrant, documented zero-rated service, exemption and unresolved evidence. No ITC for tax that was never charged or payable. Flag unexpected charges for correction. |

**T03 · Issue and recognize tax, v0.2–v0.3.** Show the supplier name, GST/HST registration number, customer name, invoice number and date, payment terms, service descriptions, ticket dates and references, quantities, unit rates, net amounts, classifications, HST rates and amounts, subtotals by treatment and CAD total due on every issued invoice. Store a fixed PDF and the line calculations. Use exact decimals. Round HST to cents consistently and reconcile the lines to the invoice. Identify whether a rate is tax inclusive or exclusive. Default to tax-exclusive prices.

- Under the regular method, recognize tax on each amount at the earlier of payment or when consideration becomes due for GST/HST purposes. Track the invoice date, date issued, contractual triggers and undue delay. An ordinary invoice generally triggers tax even if its payment terms say net 30. Partial amounts can have separate timing.
- Keep tax events separate from ticket coverage. Record amounts already recognized on a prepayment, then recognize only the remainder on issue. Route unapplied funds to review for advances, true deposits or overpayments. Never presume every unallocated receipt is tax-free or taxable. Block final close on unresolved material timing issues.
- Reallocating a receipt, having a cheque returned or waiting for collection does not automatically reduce sales tax. Preserve tax history and review the specific treatment. A customer receipt must not book tax already recognized.

**T04 · Input tax credits (ITCs), v0.4.** Capture purchased services and supplier evidence when received, independently of customer collection or the draft bill. A proposed bill alone cannot establish an ITC. Match supplier invoice number, payee, date, ticket references, net, applicable tax and total. Check supplier registration for the transaction date, commercial-use percentage, applicable restrictions, claim deadline and prior claims. Track paid or payable date, documentation received, eligible amount, deferred amount, claim period and reviewer. Do not require payment of a valid payable before evaluating its ITC. Quarantine duplicates and unexplained discrepancies.

| Total on supporting sale | Standard evidence checklist, cumulative |
| --- | --- |
| Under $100 | Supplier or intermediary identity, invoice date or applicable tax date if no invoice, total paid or payable |
| $100 through $499.99 | Also require registration number, tax amount or valid tax-included disclosure and supply statuses for mixed taxable and exempt purchases |
| $500 or more | Also require buyer or authorized representative name, service description and payment terms |

Allow linked supporting documents to supply the evidence. Flag exceptions for review. Apply the thresholds to the supplier document as a whole. An invoice covering several tickets must yield at most its own eligible tax amount.

**T05 · Corrections, v0.2–v0.5.** Preserve the original invoice. For launch support a linked full credit and reissue, including a credit note showing its type, supplier name and registration number, buyer, issue date, original reference, reason, net and tax adjustment. Retain supplier credit or debit notes too. Resolve affected cash allocations and bill status explicitly. A credit never satisfies the full-cash rule. Route qualifying adjustments to the correct period and line, including reversing previously claimed ITCs when required. Flag bad debts and later recoveries separately with evidence and review. An unpaid balance is insufficient. Never apply a correction twice or edit a previously filed snapshot.

**T06 · Reports → GST/HST, v0.5.** Build a company-wide worksheet using tax dates and claim periods. Offer separate registers for sales tax, purchases and ITCs, adjustments, exceptions and previously reported transactions. Drill through to source evidence. Truck, customer and job filters are for analysis only. Do not permit a filtered slice to become the company return.

| CRA worksheet line | Regular-method preparation |
| --- | --- |
| 101 | Total applicable sales and other revenue before GST/HST, including zero-rated and exempt sales. Retain cents internally and round the return field to the nearest dollar. Preserve separate data for optional breakdowns. |
| 103, 104, 105 | GST/HST collected or collectible once per taxable amount, plus approved additions. 105 = 103 + 104. |
| 106, 107, 108 | Eligible ITCs claimed this period, plus qualifying deductions. 108 = 106 + 107. |
| 109 | Net tax = 105 − 108. Display separately from final payment or refund. |
| 110, 111, 205, 405 | Capture applicable instalments, rebates and other debits with accountant review. Flag unsupported schedules. |
| 114, 115 | Reconcile 109 − 110 − 111 + 205 + 405. Show a negative result as refund magnitude on 114, a positive result as owing on 115, and neither for zero. Some intermediates are calculated during electronic filing. |

**T07 · Complete the books and close, v0.5–v1.0.** Until vendor and QuickBooks modules exist, provide a limited accountant entry or CSV import for other revenue, other eligible purchases, prior-period eligible claims, adjustments and instalments. Require source references, amounts, reporting period, evidence and reviewer. Compare to existing supplier costs and imports to prevent duplication. This is a tax register only. No new vendor payment workflow. Mark the worksheet incomplete until external records are reconciled or explicitly confirmed as none, including nil periods.

Export a PDF summary and machine-readable CSV detail with source IDs, exceptions, adjustments and control totals. Require a finance reviewer to approve and lock the version. Save filing confirmation, payment or refund reference and date separately after external filing. Keep an immutable copy. Route later changes to an amendment or permitted later-period adjustment with review. Store readable source records, reports, transaction history and backups in Canada by default. Generally retain them six years from the end of the year they relate to, longer for applicable exceptions and holds. Confirm location and retention obligations before disposal. Restrict tax detail to authorized users.

### Ontario release tests

| Scenario | Required result |
| --- | --- |
| Ordinary March 31 Ontario invoice, $1,000 net, no earlier trigger. April customer pays $600 then $530. Assume monthly periods for this test. | March sales $1,000, line 103 $130, gross $1,130. No draft on $600. One draft after the remaining $530. No new April tax from either payment. |
| Separate registered driver supplies taxable Ontario driver services for $600 plus $78 HST in March. Valid evidence, 100% eligible, claimed in March. No other entries except the preceding sale. | Line 106 $78 and line 109 $52 even if the customer pays in April. A later draft or settlement creates no second ITC. |
| Same sale with a qualifying zero-rated interlining purchase instead | Purchase HST and ITC are $0. Customer HST remains $130. Reject unsupported zero-rating. |
| $113 taxable advance in March for $1,000 net service invoiced in April, no other trigger | March tax $13 and April incremental tax $117. Total tax $130. Verify separate handling of a deposit under review. |
| $99.99, $100, $499.99 and $500 supporting documents | Apply the right evidence tier. Missing information defers a claim. A replayed document cannot be claimed twice. |
| Other eligible ITCs of $65 added to the $52 net example | Net tax is negative $13, yielding a $13 refund example with no other credits or debits. Repeat the import with no change. |
| Credit after filing, legacy opening balances and nil reporting period | Preserve the filed version, route corrections to review, prevent duplicate reporting and produce an explicit zero worksheet where appropriate. |

### CRA references

Reviewed 21 December 2026. Recheck guidance and the actual business arrangements at implementation and before launch.

- [Charge and collect GST/HST](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html)
- [Invoice and payment timing](https://www.canada.ca/en/revenue-agency/services/forms-publications/publications/g300-6-3/invoices-gst-300-6-3.html)
- [Freight carriers](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-specific-situations/freight-carriers.html)
- [Freight memorandum, paragraphs 54–55 on dump trucks](https://www.canada.ca/en/revenue-agency/services/forms-publications/publications/28-2/freight-transportation-services.html)
- [ITC eligibility and document thresholds](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/calculate-prepare-report/input-tax-credit.html)
- [Verify supplier registration](https://www.canada.ca/en/revenue-agency/services/e-services/digital-services-businesses/confirming-a-gst-hst-account-number.html)
- [Credit and debit notes](https://www.canada.ca/en/revenue-agency/services/forms-publications/publications/12-2/refund-adjustment-credit-gst-hst-under-section-232-excise-tax-act.html)
- [Return line instructions](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/calculate-prepare-report/instructions-preparing-return.html)
- [Reporting and electronic filing](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/file-gst-hst-return/reporting-requirements-deadlines.html)
- [GST/HST retention](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/calculate-prepare-report/gst-hst-records-keep.html)
- [Record location and retention](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/keeping-records/where-keep-your-records-long-request-permission-destroy-them-early.html)

## 6. Later releases and decisions to make now

The v1.0 launch checklist has no dependency on the following features. Add capture settings, scan status reports and extraction metrics in v1.1, then driver invitations, access controls and submission status reports in v1.2.

### v1.1 · Office scanning and AI review

1. **S01 — Intake.** Offer camera capture and file upload. Preview, rotate, retake and zoom. Support JPEG and PNG, plus phone HEIC through conversion. Store the private original, a preview, file identity and submission ID. Show upload, processing, review and failure states.
2. **S02 — Extraction.** Run a background job against the image. Extract only operational fields, including handwritten driver name or ID, truck number, ticket reference, date, sites, time, weight and units. Keep the raw reading, normalized suggestion and supporting image region when available. Blank or uncertain fields stay flagged. Never infer rates or create directory records from text.
3. **S03 — Review.** Display image and fields side by side. Highlight missing values, unclear readings, multiple possible driver matches and conflicts with known assignments. Let staff correct values, choose a match or enter everything manually if extraction fails. Keep original suggestions and human edits separately. A retry must preserve reviewed edits.
4. **S04 — Duplicates.** Check identical files and similar ticket references within the company using issuer, date, truck and job. Compare to manual entries too. Show likely matches with originals. Attach the evidence to an existing ticket, dismiss the duplicate, or retain a distinct record with a reason. Do not discard a legitimate second ticket on a shared sheet.

**Exit test.** Try a clear ticket, faint handwriting, a missing unit, two tickets on one sheet, a rephotographed manual entry and an extraction timeout. All remain traceable. An office user can finish the work without AI. No extraction can approve work or create a financial entry.

### v1.2 · Driver app

- **D01 — Driver home.** Start with an installable mobile web app using the phone camera or photo library. Show New scan, Unsent, Submitted, Needs correction and Accepted. Keep access limited to the signed-in driver's submissions in the selected company.
- **D02 — Review before sending.** The driver photographs the whole slip, checks legibility, sees the extracted details and confirms or corrects them. Use sign-in to identify the submitter. Compare the driver's name or number read from the ticket with the linked driver. Flag a mismatch for office review and preserve both identities. A photo cannot change the account owner. Company drivers submit their own drivered work. A brokered truck conflict goes to the office for classification and cannot attach the submitting driver as payee. Office staff can enter brokered slips directly. Keep any driver name printed on a brokered slip in restricted evidence and extraction history only.
- **D03 — Delivery.** Stage the image privately for extraction. On Submit, send one package to the office inbox containing the original file reference, extracted values, driver corrections, submitter, timestamps and stable submission ID. If AI is unavailable, allow image plus manual details with an extraction-failed flag. Show success only after server acknowledgement.
- **D04 — Poor connectivity.** Keep unsent captures locally with a visible retry action, scoped to the account. Resume on reconnection or reopening. Warn before discarding unsent work, prevent another user seeing it and clear the local copy after acknowledgement. Offline capture can wait for connectivity for AI. Office correction requests preserve the submission history.

**Exit test.** Photograph a ticket on a phone, lose connectivity, resume, double-tap Submit and request a correction. The office sees one submission with the original image and revision history. The driver cannot retrieve pricing, other drivers' records or an office-only note.

### v1.3 · Corrections and scale

Extend the launch credit and replacement process to partial credits and refunds, short-payment disputes, partial outgoing settlements and bulk remittance matching with a confirmation screen. A credit, write-off or discount never counts as cash. Require explicit eligibility rules for adjusted balances.

### v2.0 · Broker network

**Example.** Company A hires eight trucks from Company B. B records the tickets as drivered work for its own fleet. A receives invitations to import those same job facts as brokered work owed to B. B retains its private driver assignments. A applies its own customer and broker rates. Neither company's edits change the other's financial records.

1. **N01 — Connect.** Both companies accept a verified connection. The sender selects the recipient and tickets, previews exactly what will be shared, and publishes a versioned offer. Provide a received-work inbox and an audit history for both parties.
2. **N02 — Share narrowly.** Build a dedicated export containing only an opaque share reference, source revision, ticket reference, service date, agreed job and truck aliases, approved site and material codes, quantities, units, times and weight as needed. Exclude all rates, amounts, margins, taxes, payees, driver identities, customer records, invoice and payment details, free text, raw AI output, photos and file links. Photos can reveal handwritten rates. Use structured fields with validation and a preview.
3. **N03 — Import.** The receiver previews, maps to a local job, customer, truck and broker, resolves likely duplicates and creates a local draft. Require local review and local pricing. A repeated import returns the existing copy. Updates show a comparison for acceptance. Withdrawals block unaccepted offers and flag accepted copies for review. Neither event overwrites approved work.
4. **N04 — Prove isolation.** Test two connected companies and one unrelated company. Inspect the actual response, downloaded data, activity feeds and notifications. A price change on either side produces no external change. A receiving company cannot fetch the source file, and no other company can import the offer.

**Prepare in v0.1.** Use company-owned IDs, local truck assignments, stable workslip IDs and revision history. Separate operational data from prices and file permissions. Defer network screens, remote lookups and sharing infrastructure until v2.0.

### v3.0 · Vendors and QuickBooks

Add a vendor directory, bills, credits and manually recorded payments. Pilot QuickBooks with one company, an accounting mapping preview and a reconciliation report. Decide which system owns each customer, invoice, receipt, vendor, tax code and bill before building writes. Start with one-way export of approved records, stable external IDs, retries, a conflict queue and a dry run. Retain ticket allocations here even when another system tracks only invoice totals. A returned invoice-level payment with no remittance stays unmatched pending staff allocation. Replaying an export must not create duplicates. No external sync in v1.

### v3.1 · Banking

Decide whether banking is better left in QuickBooks after the pilot. If brought into this product, import statement lines, suggest matches to existing receipts and settlements, support split matches, and reconcile statement totals. A match must not repost money or trigger new bills. Funds transfers, cheque issuance and automated disbursement require separate decisions.

## 7. Release checklist

### v1.0 company launch

1. **L01 · Set up the company.** An administrator enters legal and trade names, addresses, contacts, CAD, Toronto time, invoice and receipt sequences, payment terms, tax settings and user permissions. Import validated customer, contractor, broker, truck, site, job and rate lists. Check both truck assignment types, inactive records and duplicate identifiers. Generate sample invoices and receipts.
2. **L02 · Reconcile opening balances.** Set the cutover date. Import outstanding tickets, original invoice and tax history, prior allocations, unapplied cash, open bills, existing settlements and claimed or deferred ITCs with original IDs. Mark previously reported amounts so they never appear twice. For a mid-period start, include earlier activity in the same tax period exactly once. Reconcile counts and amounts with the previous system. Isolate unsupported balances for manual resolution. Never invent ticket allocations or auto-draft from an unverified import.
3. **L03 · Run a parallel rehearsal.** Use the 20-truck job, the receipt and reversal examples, and the Ontario tax fixtures. Complete a billing and settlement cycle and a representative reporting period. Require zero unexplained differences in tax, receivables, cash and payables. Have the company's accountant validate actual carrier arrangements, registration, method, deadlines, credit notes, ITCs and the worksheet against their books. Do not send duplicate invoices or payments.
4. **L04 · Restore and roll back.** Restore the database, audit history, tax snapshots, PDFs and attachments together in an isolated environment. Reconcile the saved return package. Rehearse a dated export and a rollback that preserves every transaction posted since cutover. Verify all workflows with mobile access and extraction services absent.
5. **L05 · Launch one company.** Train office, billing, finance and administrator users. Assign owners for unresolved tax items, unpaid work, unmatched receipts, backups and period close. After authorization, enable live posting, verify the first invoice, receipt and bill, and reconcile daily through the first reporting period. Record filing confirmation and remittance separately. No driver onboarding is required.

## 8. Technology and deployment

**Target AWS first.** Keep fleet, manual workslips, finance, tax and reports in one application. Use server-side rules and PostgreSQL transactions. Add a scan worker only in v1.1. Introduce the installable phone web app in v1.2.

| Layer | First implementation |
| --- | --- |
| Office experience | React, Next.js and strict TypeScript |
| Server | Node.js LTS with TypeScript and Next.js server routes. Keep cloud SDKs out of financial calculations. |
| Data | PostgreSQL, SQL migrations, fixed-precision quantities, amounts in minor units and transactional allocation checks |
| Delivery | Docker images, Terraform for AWS infrastructure, GitHub Actions for tests and deployments, OpenTelemetry for diagnostics |
| Quality | Vitest for unit tests, real PostgreSQL integration tests and Playwright browser tests |

### Deployment map

| Purpose | AWS first | Azure equivalent for a later deployment |
| --- | --- | --- |
| Container registry and runtime | Amazon ECR and ECS on Fargate for the web app, with a worker added in v1.1 | Azure Container Registry and Container Apps |
| HTTPS entry point | Application Load Balancer and AWS Certificate Manager | Container Apps HTTPS ingress and certificate |
| Database | Amazon RDS for PostgreSQL | Azure Database for PostgreSQL Flexible Server |
| Ticket photos, PDFs and exports | Private Amazon S3 storage | Private Azure Blob Storage |
| v1.1 scan processing | Amazon SQS with a dead-letter queue | Azure Service Bus queue with dead-letter handling |
| v1.1 handwritten and printed workslips | Amazon Textract Core plus workslip field mapping | Azure Document Intelligence plus field mapping |
| User sign-in | Amazon Cognito via OpenID Connect | Microsoft Entra External ID via OpenID Connect |
| Workload access and secrets | IAM task roles and Secrets Manager | Managed identities and Key Vault |
| Logs, metrics and alerts | Amazon CloudWatch | Azure Monitor and Application Insights |

**Cloud milestones**

- **C01 · v0.1.** Run the web app and PostgreSQL locally. Establish container builds, automated tests and an AWS staging infrastructure plan. Prefer AWS Canada Central and confirm the region after checking service availability, data location and expected monthly cost.
- **C02 · v1.0.** Rehearse deployment, monitoring, restore and rollback with synthetic data. Check company isolation, Canadian record storage, private files, report totals and recovery. No queue or scan worker is required. Deploy to production only after explicit authorization and pilot acceptance.
- **C03 · v1.1.** Add the extraction worker and queue, measure errors and cost on permitted samples and test outage recovery. Review data handling before sending documents to a provider.

The Azure column is a migration guide. Moving later would require infrastructure changes, data transfer, identity mapping and renewed extraction tests. Only the AWS deployment is in scope now.

### Technical references

[Next.js deployment](https://nextjs.org/docs/app/getting-started/deploying) · [Node.js support schedule](https://nodejs.org/en/about/previous-releases) · [AWS Fargate](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/AWS_Fargate.html) · [RDS for PostgreSQL](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_PostgreSQL.html) · [Amazon Textract](https://docs.aws.amazon.com/textract/latest/dg/what-is.html) · [Azure Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/overview) · [Azure PostgreSQL](https://learn.microsoft.com/azure/postgresql/flexible-server/overview) · [Azure Document Intelligence](https://learn.microsoft.com/en-ca/azure/ai-services/document-intelligence/concept-read)

The implementation agent should follow [BUILD.md](BUILD.md) and use the release gates above as its acceptance criteria.

## 9. Interface design

**Design intent.** Make the most common job easy to start and the money easy to trace. Use a white workspace, cool grey canvas and restrained blue accents. Dark mode uses deep navy surfaces and lighter blue controls. Borrow the references’ clear sidebar groups, compact totals, open spacing and blue/teal charts. Prefer working lists and direct links to frequent tasks. Avoid promotional panels, decorative banking cards, background glows and unnecessary widgets.

[UI-PREVIEW.pdf](UI-PREVIEW.pdf) contains four static design references with illustrative data. Pages 1 and 2 show the same overview in light and dark modes. Page 3 shows an unposted receipt. Page 4 shows truck 107 after posting. Names, the sample logo and figures are examples. Use the active company's identity and actual authorized data in production.

### Palette and appearance

The supplied colour #0084d has five digits. This specification interprets it as **#0084DD**. Keep the brand accent configurable. A deeper shade carries small white button text in light mode. Each pair below lists foreground first when two colours are shown.

| Role | Light | Dark |
| --- | --- | --- |
| Page canvas | #F5F8FC | #09131F |
| Cards, forms and header | #FFFFFF | #101F2F |
| Sidebar | #FFFFFF | #0D1A29 |
| Secondary surfaces | #F5F8FC | #16293B |
| Main text | #101E33 | #F1F6FF |
| Supporting text | #52657C | #A4B6CA |
| Decorative dividers | #DFE6EF | #25374B |
| Control outlines | #7B8FA5 | #5B728B |
| Accent, activity series and focus | #0084DD | #55B9FF |
| Primary button text / fill | #FFFFFF / #0069B4 | #061B2F / #63BEFF |
| Current navigation and selected text / fill | #0069B4 / #E6F4FF | #86CEFF / #163758 |
| Collected, paid or approved | #067666 / #E3F7F0 | #54DAC2 / #113B39 |
| Partial payment or review needed | #90510C / #FFF3DC | #FFD084 / #403324 |
| Error or overdue | #A52A36 / #FDECEE | #FFB4BA / #47212C |

**Appearance control.** Offer Light, Dark and System in the top bar and Settings → Appearance. Default to Light. Remember the signed-in user's choice across devices. Apply the resolved theme before showing the first screen. Follow operating system changes only in System mode. Switching theme preserves filters, scroll, keyboard focus, amounts, unsaved work and the current review step. Keep printed invoices, statements, receipts and tax packages on white with dark text.

### Layout and interaction

- **Shell.** At 1440 px, use a 230 px sidebar, 74 px top bar, 32 px content gutters and 16–20 px gaps. Use 14–16 px card corners, 8–10 px controls and fine dividers. Use Inter with system fallbacks, 28 px page headings and key totals, 18 px section titles, 14–16 px body text and 12–13 px metadata. Use tabular numerals for money. Prefer thin outline icons with visible names.
- **Navigation.** Group Overview, Workslips, Fleet and Customers under Workspace. Billing holds Invoices, Receipts, Driver bills and Broker bills. Directory holds Drivers and Brokers. Finance holds Reports and GST/HST. Pin Settings and the user menu below. Fleet and Settings → Fleet lead to the same truck records. Keep the active company visible. Provide company switching for authorized memberships. Hide unauthorized and unreleased destinations.
- **Search.** The slash key focuses search outside editable controls. Find tickets, units, invoices, customers and payees in the active company. Group results by type. Show a distinguishing date, truck or reference. Opening and returning from a result preserves the previous list and filters.
- **Tables.** Use 48–52 px rows, sticky column labels, subtle separators, a clearly visible selected state and sortable columns. Right-align quantities and money. Show cents on financial documents and allocation grids, explicit CAD, units and dates. Use an em dash for unavailable values and $0.00 for actual zeros. Label work approval, collection and payee status separately. A paid customer invoice does not mean the driver is paid.
- **Responsive behaviour.** At 1024–1279 px, collapse the sidebar to a labelled-on-focus icon rail and use two summary columns. Below 1024 px, use a navigation drawer and stack chart panels. Below 768 px, use one form column and a collapsible total bar above the primary action. For allocations keep the ticket, open balance, amount input and remaining amount together. Let dense comparison tables scroll inside their own region. Never obscure active fields with sticky actions.
- **Accessibility.** Target WCAG 2.2 AA. Require 4.5:1 contrast for ordinary text and 3:1 for essential control edges and large text. Use a visible offset focus ring, text with status symbols, keyboard controls, accessible names and an equivalent data table for charts. Use a distinct dash or marker for the second series. Respect reduced motion. Provide 44 px touch targets on narrow screens. Preserve context at 200% zoom.
- **States.** Each list needs loading, empty, no-results, retry and permission states. Do not display placeholder money while loading. Distinguish an empty account from a filtered empty list. Preserve edited values on validation or network failure. Show exactly which action succeeded and link to the record. On a posting timeout, check its existing request before enabling retry.

### Screen requirements and release gates

| Milestone | Screen | What users should be able to do |
| --- | --- | --- |
| v0.1 · UI01 | Shell and manual operations | Start a workslip from Overview or a truck, enter the job and measurements, see exactly one driver or broker, review duplicates and approve. Provide Save draft and Submit for review. Show work counts until financial modules exist. |
| v0.2 · UI02 | Invoice builder | Filter eligible tickets on the left. Keep selected count, net, HST and gross visible on the right. Preview the numbered document and use a distinct Issue invoice confirmation. Show why reserved or incomplete tickets are unavailable. |
| v0.3 · UI03 | Record receipt | Put customer, date, method, reference and amount above a grid grouped by invoice. Show each ticket, truck, open amount, editable allocation and resulting balance. A persistent summary shows received, applied, unapplied and affected tickets. Review receipt leads to explicit Post receipt. |
| v0.4 · UI04 | Driver and broker bills | Separate queues by payee type. Show waiting, held, draft, approved and settled totals. Open any line to its ticket, agreed cost and eligible coverage. Distinguish supplier evidence from the proposed bill. Explain holds beside the affected row. Separate approval from recording an external settlement. |
| v0.5 · UI05 | GST/HST and reports | Put company, period, accounting method and lock status above the worksheet. Show sales tax, claimable credits, adjustments, net tax and estimated balance separately. Each total opens supporting entries. Keep missing evidence and incomplete external reconciliation visible before closing. |
| v1.0 · UI06 | Overview, fleet and launch | Show invoiced gross and receipts for the period, open invoices and draft bills at cutoff. Compare weekly invoicing and receipts for 13 weeks ending at the cutoff. Count distinct working trucks by ownership. Link recent workslips and every total to filtered records. Provide a dismissible setup checklist until launch tasks are complete. |

**Truck profile.** Lead with unit, status, edit and new ticket actions. Follow with billed, applied, open and agreed cost totals. Show the service range, cutoff, ownership and assignment. Provide Workslips, Assignments, Invoices, Collections, Driver bills or Broker bills, and Documents. Display the historical payee when opening old work. A user without finance permission sees only permitted operational details.

**Receipt preview acceptance example.** The $1,000 EFT on page 3 applies $565 to WS-2021, $96 to WS-2022 and $339 to WS-2028. WS-2029 receives $0. Exactly two tickets qualify for driver drafts if terms are complete. The broker ticket has $356 open and remains ineligible. Its money cannot be redirected by a theme change or a filter. The $226 untouched ticket remains unpaid. The unallocated receipt balance is $0.00. Review must make these consequences visible before posting.
