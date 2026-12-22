# Launch readiness — v1.0

As of 22 December 2026. This page keeps five kinds of readiness apart. Only the first is done by the
app and its tests. The others need people, and the app only records them.

| | Kind | State |
| --- | --- | --- |
| 1 | Automated checks (the app and its tests) | **Passed** |
| 2 | Business review (your people) | **Not started** |
| 3 | Accountant validation (your accountant) | **Not started** |
| 4 | External filing (CRA, outside the app) | **Not started.** The app never files. |
| 5 | Actual deployment (hosting) | **Not done.** The app runs on this computer only. |

**Settings → Launch** in the app shows the same five groups for your company, worked out each time
the page opens, and holds the sign-offs.

## 1. Automated checks: passed

Run on 22 December 2026 with made-up data only:

| What | Evidence |
| --- | --- |
| Fleet comparison: trucks 07 and 08 on one invoice at $500 and $400; $500 applied to 07 and $50 to 08 | 07 shows $500 collected and $0 open, 08 shows $50 collected and $350 open; only 07's driver gets a draft bill; after a new driver, renumbering 07 and paying the bill, the earlier work keeps driver and number 07; filtered to the earlier service month, the payment shows as of its date; every check against company totals is 0 |
| No money for people without billing rights | A clerk sees tickets and quantities, with no money on screen or in the CSV |
| Opening balances | Tax already reported is never reported again; tax not yet reported goes in once; money is applied only where the file says; the same file or row is never posted twice; pay is held until the batch is checked |
| A reported invoice brought in again | Refused: the invoice number and its rows are already in the app, and the tax register is unchanged |
| Imports | Preview first; the same file twice adds nothing twice; names already in the app and bad references are shown, not guessed |
| Going live | Refused until every required check and sign-off is done; one company at a time |
| Daily reconciliation | Each figure worked out two ways agrees |
| Restore | A locked GST/HST return still matches line by line after a restore; a missing PDF fails the check |
| Backup, restore check, restore, rollback on this computer | Rehearsed; see `infra/RUNBOOK.md`, "Rehearsal record". Your company's records were unchanged |
| Accessibility | WCAG 2.2 AA scan, 200% zoom, keyboard, reduced motion, System mode in light and dark |
| Whole app | 255 unit and database tests and 57 browser tests pass; type check, lint, formatting and build pass |
| AWS plan | `terraform validate` passes for staging and production. Not applied |

## 2. Business review: needs your people

Each item is signed off on **Settings → Launch** by the person who checked it.

Before going live:

- [ ] Your company's details, GST/HST settings, people, customers, drivers, brokers, trucks, sites,
      jobs and rates are entered or imported, with no duplicate names.
- [ ] The cutover date is chosen.
- [ ] Opening balances are imported, compared with your previous system's aged receivables, and
      marked checked. Or: signed off that nothing was open.
- [ ] A sample invoice and receipt are checked.
- [ ] A parallel rehearsal is done: one billing and pay cycle and one reporting period run in both
      the old system and the app, with no unexplained differences in tax, receivables, cash and
      pay.
- [ ] The people who enter, review, bill and pay are trained on their own tasks.
- [ ] You have restored a backup and rolled back a version yourself, following the README.
- [ ] Someone owns each kind of open item: GST/HST items, unpaid work, unmatched receipts, backups
      and period close.
- [ ] Going live is authorized, and recorded with who authorized it.

After going live:

- [ ] The first live invoice, receipt and driver or broker bill are checked.
- [ ] The daily reconciliation is saved every day until the end of the first reporting period.

## 3. Accountant validation: needs your accountant

- [ ] Opening balances and settings are checked against your books.
- [ ] The GST/HST method (regular) and filing frequency are confirmed with the CRA account.
- [ ] Your actual arrangements with drivers and brokers, their GST/HST registrations, credit notes,
      input tax credits and the worksheet are checked against your books.

The app cannot sign these for your accountant.

## 4. External filing: always outside the app

- [ ] The first GST/HST return after going live is filed (and paid or refunded) with the CRA, by
      you or your accountant, in My Business Account or your other software. It is then recorded
      in the app.

If you file with QuickBooks Online or other software, use the GST/HST reports to check that return.

## 5. Actual deployment: needs your authorization

- The app runs on this computer only, with Docker Desktop. Nothing was created in AWS.
- The AWS plan (Canada Central), monitoring, deploy and rollback steps are written and checked
  offline. Monthly cost assumptions: about **US$115 for staging** and **US$240 for production**.
  These are assumptions, not quotes; see `infra/RUNBOOK.md`.
- Going to AWS needs your written go-ahead, an AWS account, and a second person to review the plan.
  Production comes only after the pilot is accepted.

## 6. Scanning with AI (v1.1): optional, needs your approval

Going live does not depend on it. Scans can always be split and typed in by hand.

- [ ] Decide whether ticket images may be sent to Anthropic. Check Anthropic's commercial terms and
      your customer agreements, then tick the approval in **Settings → Scanning**.
- [ ] Add the API key (README, "Turn on AI reading") and set a monthly limit.
- [ ] Try it on a few real tickets you are allowed to use: a clear one, faint handwriting, a sheet
      with two tickets, and one already typed in. Compare every draft with its image, then look at
      **Reports → Scanning** for how many suggestions were kept and what it cost.

Automated so far, with made-up tickets and a test reader: 290 unit and database tests and 61
browser tests pass at v1.1.

**Risk on this computer:** it restarts by itself about once an hour (its Windows evaluation licence
has expired). The app and its data survive each restart, but anyone using it at that moment is
interrupted, and Docker Desktop has to be started again. Fix this, or move the app to a computer or
host that stays on, before you rely on it every day. Keep copying backups off this computer.
