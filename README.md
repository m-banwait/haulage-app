# Haulage app — v1.1

Office software for a haulage company: company and GST/HST setup, fleet, drivers, brokers, customers,
manual workslips (tickets), review and approval, invoicing with HST, PDFs and credit notes, customer
receipts applied ticket by ticket, with statements and aging, and driver and broker bills with their
invoices and input tax credits, and GST/HST returns with period close. If you file GST/HST in
QuickBooks Online or other software, return preparation can be turned off and the app keeps only
the GST/HST reports.

v1.0 adds what you need to start using it for real: a fleet comparison report, imports for your
customers, drivers, brokers, sites, jobs and rates, opening balances from your previous system, a
launch checklist with sign-offs, a daily check after going live, restoring from a backup, rolling
back to the previous version, and a full data export.

v1.1 adds scanned tickets: upload a PDF from the office scanner or take a photo, and each ticket in it
becomes its own draft workslip with its pages attached. With AI reading turned on, Claude fills in
the drafts for a person to check. The Overview now leads with revenue, and the ticket tables are
compact so long lists fit on one screen.

Everything runs on this computer. Nothing is sent to the internet, except scanned ticket images
when you turn on AI reading yourself (see [Scanned tickets](#scanned-tickets)).

## What you need

- **Docker Desktop**, installed and running. Look for the whale icon in the taskbar. Wait until it
  says "Engine running".
- This folder: `Documents\haulage-app`.

## Start the app

1. Open **PowerShell**.
2. Go to the app folder:

   ```powershell
   cd "$HOME\Documents\haulage-app"
   ```

3. Start it:

   ```powershell
   docker compose up -d --build
   ```

   The first start takes about 3–5 minutes. Later starts take under a minute.

4. Open **http://localhost:3000** in your browser.

**After restarting the computer**, open Docker Desktop and wait until it says "Engine running". The
app then starts by itself within a minute. To make this automatic, turn on Docker Desktop →
Settings → General → **Start Docker Desktop when you sign in to your computer**.

## Sign in to the demo company

The demo company is **Ridgeline Haulage (Demo) Ltd.** All its people, trucks and tickets are made up.

| Email | Password | Can do |
| --- | --- | --- |
| admin@demo.test | haulage-demo | Everything, including settings, rates, invoices, receipts and bills |
| reviewer@demo.test | haulage-demo | Enter, review and approve tickets. Cannot see rates, invoices, receipts or bills. |
| clerk@demo.test | haulage-demo | Enter tickets and save drafts. Cannot approve, or see rates, invoices, receipts or bills. |

The demo company comes with:

- an issued invoice for Bluewater Paving (INV-1001) and a receipt (RC-1001) that pays part of it
  and leaves $25.00 not yet applied;
- older Bluewater and Stonebridge work, invoiced and paid in full by cheque. Its tickets are on
  draft driver and broker bills, ready to approve;
- one driver bill already approved and paid (DB-1001);
- two tickets held because a driver's GST/HST registration is not recorded;
- the broker's own invoice DEMO-INV-4471, waiting for the input tax credit decision;
- a draft invoice for Stonebridge Aggregates;
- Priya Nair driving truck 05 for the day the demo was loaded and the day after, while its default
  driver, Omar Haddad, is off.

If you installed the app before v0.4, the demo has no bills yet, and before this update it has no
driver set for a day. Run `docker compose run --rm reset-demo` to reload the demo with them. This also removes anything you
added to the demo company yourself, such as test tickets or trucks. Your own company is not touched.

## Everyday commands

Run these in PowerShell, inside the app folder.

| To do this | Type this |
| --- | --- |
| Stop the app (your data is kept) | `docker compose stop` |
| Start it again | `docker compose up -d` |
| Install a new version I give you (data is kept) | See "Install a new version" below |
| Back up everything | `docker compose run --rm backup` |
| Prove the newest backup can be restored | `docker compose run --rm restore-check` |
| Check the app's health, backups and open problems | `docker compose exec app npm run ops:check` |
| Reset the demo company only | `docker compose run --rm reset-demo` |
| See what the app is doing if something goes wrong | `docker compose logs app --tail 50` |
| See what the scan reader is doing | `docker compose logs worker --tail 50` |

**Reset the demo company** reloads Ridgeline Haulage (Demo) Ltd. with fresh sample data. It never
touches any other company. The database itself refuses to delete a company that is not the demo.

## Backups, restore and new versions

### Back up

```powershell
docker compose run --rm backup
```

This saves three files in the `backups` folder, named with the date and time (UTC), for example
`haulage-20261222-093152`:

- `.dump` holds the database, with every company and its full change history;
- `-files.tar.gz` holds PDFs, photos, attachments, logos and GST/HST return packages;
- `.sha256` holds fingerprints that prove the other two files have not changed.

Keep the three files together. Copy them somewhere safe, such as a USB drive, at least once a week.
**Settings → Backups and restore** shows when the last backup was taken.

### Prove a backup can be restored

Do this once a month, and after every new version:

```powershell
docker compose run --rm restore-check
```

It restores the newest backup into a separate scratch copy. It checks that every PDF and attachment
matches its fingerprint, and that every locked GST/HST return still matches the restored figures,
line by line. Your live data is not changed. It ends with **RESTORE CHECK PASSED**, and the result
appears in **Settings → Backups and restore**. To check an older backup, run
`$env:BACKUP="haulage-20261222-093152"` first, then the same command.

### Restore a backup

Restoring replaces **every company's** data with the backup's. Anything entered after that backup
is no longer in the app, although it is kept in a safety copy. Only do this if the data is damaged.

1. Stop the app:

   ```powershell
   docker compose stop app worker
   ```

2. Restore, using the name of the backup you want (without `.dump`):

   ```powershell
   $env:BACKUP="haulage-20261222-093152"; $env:CONFIRM="RESTORE"; docker compose run --rm restore
   ```

   It first saves a safety backup of the current data (`pre-restore-…` in the `backups` folder).
   It then restores into a new database and swaps it in. The old database is kept under the name
   it prints (`haulage_before_restore_…`).

3. Clear the two settings so they are not reused by mistake, then start the app:

   ```powershell
   Remove-Item Env:BACKUP, Env:CONFIRM
   docker compose up -d
   ```

4. Check it: `docker compose exec app npm run ops:check` should end with **RESULT: OK**.

To undo a restore, restore the safety backup the same way, with
`$env:BACKUP="pre-restore-…"` and the name it printed.

### Install a new version

1. Back up: `docker compose run --rm backup`
2. Keep the current version, so you can go back to it:

   ```powershell
   docker tag haulage-app:local haulage-app:previous
   ```

3. Install the new version: `docker compose up -d --build`

### Go back to the previous version (rollback)

If a new version misbehaves:

```powershell
docker compose stop app worker
docker tag haulage-app:previous haulage-app:local
docker compose up -d --no-build
```

Everything you entered with the new version stays in the database. Database changes are only ever
added, never removed, so the previous version simply ignores what it does not know. To move
forward again later, run `docker compose up -d --build`.

## Set up your real company

1. Sign in as `admin@demo.test`.
2. Open **Settings → New company**. It is also in the user menu: click your initials at the top
   right. Enter your company's details and choose **Create company**.
3. You are now in your new company. In **Settings → Users**, add yourself with your own email, a
   starting password and the **Administrator** role.
4. Sign out from the user menu (top right), then sign in with your own email.
5. Change your password: user menu → **Change password**.
6. In **Settings → Users**, remove the access of `admin@demo.test`. The demo password is printed on
   the sign-in page, so this account should not stay in your real company.
7. Follow the setup checklist on the **Overview**. It covers the GST/HST account and filing method,
   people, customers, drivers and brokers, trucks and rates.
8. Add your logo: **Settings → Company details → Logo**. See the next section.

Your real company's records live in the same database as the demo. They stay separate, and a demo
reset never touches them.

When you no longer need the demo sign-in hint on the sign-in page, delete the line
`SHOW_DEMO_LOGIN: "true"` in `docker-compose.yml`. Then run `docker compose up -d`.

## Start using the app for real (launch)

**Settings → Launch** guides you from setup to your first live day. Try every step in the demo
company first. Then do it in your own company.

### 1. Choose the cutover date

On **Settings → Launch**, under **Cutover date**, pick the first day the app keeps your records.
Work before that day stays in your previous system. Only what is still open on that day comes in
as opening balances (step 3).

### 2. Import your lists

**Settings → Imports** has a tab each for customers, drivers, brokers, sites, jobs, customer rates
and pay rates. Trucks are imported from **Fleet → Import**.

1. Choose **Download template** and fill it in with a spreadsheet program. Save it as CSV.
2. Choose the file, then **Check file**. Every row is shown as new, already in the app, already
   imported, or with an error explaining what to fix.
3. Choose **Add …**. Rows with errors and rows already in the app are skipped. Importing the same
   file again adds nothing twice.

Import in the order of the tabs: sites before jobs, and customers before jobs and rates.

### 3. Bring in opening balances

**Settings → Launch → Opening balances** brings in what your previous system still had open on the
cutover date. One CSV file holds:

- each **unpaid or part-paid ticket**, on its original invoice, with its original invoice number;
  how much the customer already paid on it; whether its GST/HST was already reported on a return;
  and whether the driver or broker was already paid;
- **money received but not applied**, such as a cheque you have not matched yet.

Then:

1. Choose **Download template**, fill it in, then **Check file**. Compare the totals shown (open
   amount, tax already reported, unapplied money) with your previous system's aged receivables.
2. Choose **Post … rows**. The whole file goes in together, or nothing does if any row has an error.
   GST/HST that was already reported is marked as reported and is never reported again.
3. Open the batch, compare it once more, describe what you checked, and choose **Mark checked and
   release held pay**. Until then, driver and broker pay for these tickets is held.

If nothing was open at cutover, sign off **No opening balances to bring in** instead.

### 4. Owners, backups and sign-offs

Still on **Settings → Launch**:

- **Owners:** choose who looks after each kind of open item: GST/HST items, unpaid work, unmatched
  receipts, backups and period close.
- **Backups:** take a backup and run the restore check (see above).
- **Sign-offs:** each one records who checked what, and when. The business checks are a sample
  invoice and receipt, a parallel run against your previous system with no unexplained
  differences, training, and a restore rehearsal. Two checks belong to your accountant. The app
  cannot do these for you. It only records them.

The **Launch readiness** panel keeps these apart: what the app checks by itself, what your business
signs off, what your accountant signs off, filing with the CRA (always outside the app), and hosting.

### 5. Go live

When every required check is green, enter who authorized it under **Go live** and choose **Record
go-live**. Only one company on this computer can be live (the demo does not count).

### 6. After going live

- Sign off your **first live invoice, receipt and driver or broker bill** once you have checked
  each one.
- Every day until the end of the first GST/HST period, open **Daily reconciliation**. Each figure
  (open invoices, unapplied money, bills owing and this period's GST/HST) is worked out two ways,
  and they should match. Save the check for the day. If there is a difference, the app asks you to
  explain it.

The setup and launch checklist also shows on the **Overview**. Choose **Hide** to remove it; it
comes back from **Settings → Launch**.

## Add your company logo

Only Administrators can do this. Each company has its own logo.

1. Make your logo file. It must be a **PNG or JPEG** of 2 MB or less. A wide logo with a
   transparent background looks best.
2. Open **Settings → Company details** and scroll down to **Logo**.
3. Under **Main logo**, choose **Choose File**, pick your file, then choose **Upload logo**.
   The logo appears at the top of the menu straight away, for everyone in your company.
4. Optional: if your logo is dark, upload a white or light-coloured version under
   **Dark-theme version**. People who use the Dark theme see that one instead. Without it, the
   main logo is shown on a white panel so it stays readable.

To change the logo, upload a new file with **Replace logo**. To go back to the standard truck mark,
choose **Remove logo**. Logos are saved with your attachments and included in backups. Your logo
also appears at the top of your invoices and credit notes.

## Drivers and trucks

Any driver can drive any of your own trucks on any day. A truck's driver is never locked in.

- **Default driver (optional).** Open **Fleet**, then the truck, then the **Drivers** tab. Under
  **Set the default driver**, choose the driver and the start date. New tickets for that truck
  suggest this driver. An Administrator can change or end the default at any time. Tickets that are already
  approved keep the driver recorded on them.
- **A driver for a day.** On the same tab, under **Drivers by day**, choose the driver and the day,
  then **Set driver**. For several days in a row, also fill in **Until** (up to 31 days). New
  tickets for that truck and day suggest this driver instead of the default. **Remove** takes the
  day away; tickets then suggest the default driver again. Reviewers and office clerks can do this
  too.
- **On the ticket.** In **Truck and payee**, the **Driver** box shows who the app suggests and why.
  Choose anyone else if another driver did the work, for example when two drivers swap trucks
  halfway through the day. Each ticket still pays exactly one driver.

If the driver for a day changes after a ticket was saved, the reviewer is asked to edit the ticket
and confirm who drove before approving it. A brokered truck's work always belongs to its broker,
so these choices are only for your own trucks.

## Scanned tickets

Open **Scans** in the menu, then **Scan or upload tickets**.

- **Take a photo** opens the camera on a phone or tablet. One ticket per photo works best, flat and
  in good light. You can rotate or retake it before uploading.
- **Choose files** takes PDFs from the office scanner, and photos. A PDF can hold many tickets, and
  a page can hold more than one.

Choose **Upload**. Each ticket becomes its own **draft** workslip. Its pages are attached to it as a
PDF you can open from the workslip. The whole original file is kept too: **Open the original** on
the scan, or **Original file** beside the draft.

If you choose a file that was uploaded before (the very same file), the upload stops and asks first.
It names the earlier scan, with a link to open it. Choose **Upload anyway** to store and read it
again, or **Don't upload** to leave it out. Nothing is stored until you choose.

### Without AI reading (how it starts)

AI reading is off until an administrator turns it on. Until then, split each scan yourself:

1. Open the scan from **Scans**.
2. Under **Split by hand**, choose **One ticket per page**, or **By the pages I list**. For example,
   `1, 2, 2, 3` makes four tickets, and page 2 holds two of them. For a photo, enter how many
   tickets it shows.
3. Choose **Make drafts**. The first draft opens beside its image.
4. Type in the ticket and choose **Save draft**. The next ticket from the same scan opens straight away.

### Turn on AI reading

Each company uses its **own** Anthropic API key, and Anthropic bills that company's account. Only a
company administrator can add, see or remove it. Keep the key private, like a password: anyone with
it can run up charges on the account.

1. Sign in at **console.anthropic.com** (a Claude Console account, separate from claude.ai). Set up
   billing, then open **API keys** and choose **Create key**. Copy the key. It starts with `sk-ant-`.
2. In the app, sign in as the company's administrator and open **Settings → Scanning**.
3. Under **Anthropic API key**, paste the key and choose **Save key**. The app asks Anthropic whether
   it accepts the key (this costs nothing), then stores it encrypted. After that the page shows only
   its last 4 characters, for example `sk-ant-…AbCd`.
4. Under **AI reading**, read **Before turning it on**: it explains what is sent to Anthropic and how
   it is handled. If you agree, tick the approval, tick **Read new scans with AI**, and set a
   **Monthly limit (US dollars)**. Choose **Save**.
5. The box under **AI reading** should now say that new scans will be read. If it says the scan
   worker is not running, run `docker compose up -d` and wait a minute.

How the reading works:

- Claude (model Claude Opus 5.5) reads each scan **twice, independently**. The app compares the two
  readings. A value the two disagree on is left blank and flagged for a person.
- Trucks, customers, jobs and units are matched to your own lists by the app, never guessed. A unit
  written only as "T" is left for a person, because it could mean tonnes or tons.
- If Claude's safety checks decline a page, Anthropic retries it on another Claude model in the same
  request (a "server-side fallback"). The reading records which model answered.
- Nothing is approved by the reading. A person checks every draft against its image.
- If a reading fails, it is tried 3 times, then the scan is left for you to split by hand. Nothing is
  lost.
- **Reports → Scanning** shows how many pages and tickets were read, how many suggested values
  people kept, and the estimated cost in US dollars. When the monthly limit is reached, new scans
  are split by hand until the next month.

To turn AI reading off, untick **Read new scans with AI** in **Settings → Scanning**. To change the
key, paste the new one and choose **Replace key**. To remove it, choose **Remove key**: AI reading is
turned off with it.

The key is not in backups or in **Download company data**. If you restore a backup on another
computer, **Settings → Scanning** says the key cannot be read there: paste it again and choose
**Replace key**.

### Delete a scan

1. Open the scan from **Scans**.
2. Under **Delete this scan**, choose **Delete scan**, then **OK** to confirm.

The scan and its file are removed for good. What it cost to read stays in the month's total, and the
change history records who deleted it.

A scan can't be deleted once a workslip was made from it or has its pages attached: those pages are
the workslip's evidence. The page says which workslips. Choose **Close** under **More** instead. A
scan that is being read can be deleted once the reading finishes.

## Invoices

Only the Administrator and Finance roles can see invoices. Find them under **Billing → Invoices**.

### Before your first real invoice

The app checks each of these when you review an invoice, and links to the right page if one is
missing:

1. **Settings → GST/HST**: your GST/HST number, the date your registration started, and your
   filing method and frequency. Reporting periods must exist for the invoice date.
2. **Settings → Rates**: a customer price for each customer, unit and date you bill.
3. **Settings → Sites**: the province of each site. It defaults to Ontario. Work delivered outside
   Ontario is held for tax review.
4. **Settings → Invoicing**: the invoice number to start from (for example, continue after your
   last paper invoice), your usual payment terms, and a note printed on every invoice.
5. Optional, on each customer's page: their own payment terms, and their sales tax rule. The rule
   is "standard HST" unless you change it.

### Make and send an invoice

1. Choose **New invoice**, pick the customer and choose **Start invoice**.
2. Tick the approved tickets to bill. Filter by date, job, truck, or driver or broker. The running
   total shows on the right. Choose **Add … to invoice**.
3. Check the invoice details: invoice date (empty means the day you issue it), terms, the
   customer's PO or reference, and a note.
4. Choose **Review and issue**. Fix anything listed in red. Then choose **Issue invoice**. The
   invoice gets its number, and its amounts and PDF are frozen.
5. Choose **Download PDF** and send it to the customer yourself, for example by email.
6. Under **Sent to the customer**, record the date, how you sent it and who to.

### Fix an issued invoice

An issued invoice is never changed. Instead, open it and, under **Correct this invoice**, open
**Credit … in full**. Enter the reason and choose **Issue credit note**. This creates a credit note
(CN-…) that cancels the invoice in full, including the tax. If **Start a replacement invoice with
the same tickets** stays ticked, a new draft with those tickets opens so you can fix it and issue it
again.

To take a ticket off a draft, choose **Remove** next to it. To throw a draft away, use **Discard this
draft**. Its tickets become free to bill again.

### Sales tax

Each GST/HST return has a **Sales** tab listing the HST on every invoice and credit note in that
reporting period. It also lists HST on money a customer paid before the work was invoiced (see
"Money paid in advance" below). Choose **Export CSV** to give it to your accountant. See
"GST/HST returns" below.

### An invoice that has payments

To credit an invoice that customers have already paid money on, tick **Return the … already paid to
its receipts as unapplied money** in the credit form. The money goes back to the receipts that paid
it, ready to apply to the replacement invoice. A credit note is not a payment.

## Receipts

Only the Administrator and Finance roles can record receipts. Find them under **Billing → Receipts**.

### Before your first real receipt

Open **Settings → Receipts**:

1. **Next receipt number**: for example, continue after your last paper receipt. Receipts start at
   RC-1001.
2. **Payment methods**: EFT, cheque, Interac e-Transfer, wire, cash and credit card are ready. Add
   your own, or turn off the ones you never use.
3. **Who may reverse or move posted money**: Administrators and Finance, or Administrators only.

### Record money you received

1. Choose **Record receipt**. You can also start from a customer's page or an invoice's page.
2. Pick the customer. Their open tickets appear below, grouped by invoice.
3. Enter the date received, the method, the cheque or transfer number, and the amount. You can
   attach the customer's remittance (PDF or photo).
4. Type the amount paid on each ticket in **Apply**. The app never spreads money over an invoice by
   itself. To pay several tickets in full, tick them and choose **Fill selected**. Use the search
   box to find an invoice, workslip, ticket or truck number.
5. The panel on the right shows received, applied and unapplied money, and how many tickets end up
   paid, partly paid or unpaid.
6. Choose **Review receipt**, check the summary, then choose **Post receipt**. The receipt gets its
   number, and a customer receipt PDF is saved.

If the reference matches an earlier receipt, or the same customer paid the same amount on the same
day, the app asks why this is a different payment before posting.

### Money not applied to a ticket

Money you do not apply to a ticket stays on the customer's account. **Receipts → Unapplied money**
lists it. Open the receipt and choose **Apply money** when you know what it pays.

Someone with the GST/HST review permission (Administrator or Finance) also decides what the
unapplied money is: an advance for future work, a deposit held, or an overpayment. **Receipts →
Needs a decision** lists receipts waiting for that decision. See the next section for the tax.

### Money paid in advance

When unapplied money is marked as an **advance for future work**, its HST is reported in the period
it was received. When that money later pays an invoice, the app takes the HST already reported off
again, in the invoice's period, so it is never reported twice. If that period is closed, the
adjustment goes in the current period and is marked for review. A deposit or an overpayment has no HST until
it pays an invoice.

### Fix where money went

Open the receipt. Under **Correct where the money went**, open the ticket and choose:

- **Reverse**: takes some or all of the money off that ticket and back into the receipt's
  unapplied money. Enter the effective date and a reason.
- **Move to another ticket**: takes it off one ticket and puts it on another in one step.

To undo a whole receipt, for example a bounced cheque, use **Reverse this receipt** at the bottom
of the receipt page. Every correction keeps the original entries, and the customer receipt PDF gets
a new version.

### Statements and balances

- A customer's page shows what they owe, their unapplied money, and their last receipts. Choose
  **Statement** for a printable statement for any date range.
- **Reports → Receipts and balances** shows customer aging on any date, unapplied money, receipts by
  month and every allocation and reversal. Choose **Download CSV** for the aging.
- Each invoice shows what is paid on each ticket. Each truck has a **Collections** tab, and each
  workslip shows its customer payment.

## Driver and broker bills

Only the Administrator and Finance roles can see bills. Find them under **Billing → Driver bills**
and **Billing → Broker bills**. The app never sends money. You pay drivers and brokers as you do
today, then record it here.

### Before your first real bill

1. **Settings → Driver and broker bills**: choose the pay period (weekly, every two weeks, twice a
   month or monthly), the days you take to pay, and the bill numbers (DB-1001 for drivers and
   BB-1001 for brokers, to start). You can also choose who may approve bills and record payments.
2. **Settings → Rates**: give each driver and broker a pay rate for the units they work in. A ticket
   with no pay rate on its work date is held.
3. Each driver's and broker's page: record whether they are registered for GST/HST on the work date.
   A ticket for someone whose status is not recorded is held.
4. A broker who does only qualifying interlining can be set to **zero-rated freight** on their page,
   under **Purchase GST/HST**, with a reason. Drivers are never zero-rated.

### How tickets get onto a bill

A ticket goes on a draft bill as soon as its customer has paid it **in full, tax included**. Other
unpaid tickets on the same invoice do not matter. Drivered work goes only on the driver's bill, and
brokered work only on the broker's bill. Each driver or broker has one draft per pay period. The
amount is their agreed rate times the approved quantity, plus GST/HST if they are registered. It is
never the customer's price.

When you post a receipt, its review says which tickets go on which draft bill, and which are held.

- **Waiting** lists approved work the customer has not fully paid yet, with the date the driver or
  broker is due to be paid.
- **Holds** lists fully paid tickets that cannot go on a bill yet, with the reason. Fix the reason
  (for example add the missing rate), then choose **Check again**. You can also hold a ticket by
  hand from its bill.

### Approve a bill and record the payment

1. Open the draft bill. Check the tickets, amounts and customer payments.
2. Choose **Approve**. The bill gets its number, its totals are frozen, and a pay statement PDF is
   saved. The pay statement never shows customer prices or receipts.
3. Pay the driver or broker outside the app, for example by online banking.
4. Open the bill again and fill in **Record the payment**: the date, how it was paid and the
   reference. Choose **Mark paid**.

If a payment was recorded by mistake, use **Correct this payment record** on the bill. An approved
bill that is not paid yet can be cancelled with a reason. Its tickets go back on a new draft.

### When a customer payment is taken back

If money comes off a ticket later (a reversal, a bounced cheque or a credited invoice):

- on a draft bill, the ticket is taken off the draft;
- on an approved bill, the whole bill is put on hold and cannot be marked paid;
- on a bill already paid, nothing is changed and an exception appears under **Exceptions** for
  finance to look at. Nothing is recovered automatically.

The receipt and invoice pages warn you about this before you make the change.

### A driver's or broker's own invoice

When a driver or broker sends you their invoice, record it with **Record driver invoice** (or
**Record broker invoice**). Tick the tickets it covers and attach the document. The app compares it
with the agreed pay, ticket by ticket, and flags differences. The bill still pays the agreed rate.

The same document supports your input tax credit (ITC) on the GST/HST you pay them. Someone with
the GST/HST review permission opens the document and chooses **Claim**. If something required is
missing, such as the supplier's registration number, the claim waits until it is added. A
document can be claimed only once. A credit note from the supplier reduces the claim.

### Paid before the customer paid

If you already paid a driver or broker for a ticket, open the ticket's workslip page and use
**Paid already, outside the app?** in the **Driver and broker pay** card. That ticket is never
proposed for payment again.

### Reports

- **Reports → Bills and payees** shows, for each driver and broker, what is waiting, held, on a
  draft, approved and paid. Administrators and Finance also see the margin.
- Each truck has a **Driver or broker costs** tab, and each driver's and broker's page shows their
  pay and bills.

## GST/HST returns

The app prepares each GST/HST return from the invoices, credit notes, advances and input tax
credits already recorded, plus anything you add from outside the app. **It never files a return or
pays the CRA.** You do that yourself, then record it here. Only the Administrator and Finance roles
see returns. Find them under **Finance → GST/HST**.

### If you file with QuickBooks Online or other software

You can turn return preparation off and keep only the GST/HST reports:

1. Open **Settings → GST/HST**.
2. Under **Return preparation**, choose **File with other software (QuickBooks Online or
   similar)**, then **Save return preparation**.

**Finance → GST/HST** then becomes **GST/HST reports**. It shows, for each reporting period, the
sales before tax, the GST/HST you charged, the input tax credits recorded on supplier invoices, the
net amount and the due dates, with a chart and a **Summary CSV**. Open a period to see its **Sales**
and **Purchases** registers, each with a CSV download. The worksheet, outside entries, approval,
accountant package and filing records are hidden, and the app refuses them. HST is still charged on
every invoice and recorded exactly as before.

These figures cover only what is recorded in this app. Use them to check the return you prepare in
the other software. To use the worksheet again, choose **Prepare returns in this app** on the same
page. Returns you approved or filed before you switched stay in the app, and their files can still
be downloaded.

### Before your first real return

1. **Settings → GST/HST**: check the legal name, the GST/HST account number, the filing frequency
   and the fiscal year-end. Set **Method** to **Regular method** and enter the date it was
   confirmed. The app prepares the regular method only. If you use the Quick Method, the return
   page says so, and you prepare that return with your accountant.
2. On the same page, **Keep tax records for (years)** is 6 by default. Change it only if your
   accountant says so.

### Close a period

1. Open **Finance → GST/HST**. The list shows every period, its status and when it is due. The
   chart shows the GST/HST you charged and the credits you claimed for the last 12 periods.
2. Open the oldest period marked **To close**. The **Worksheet** tab shows the CRA lines 101 to
   115, and lists anything that must be done before you can approve.
3. Open **Outside the app**. Add anything the return needs that is not in this app: other
   revenue, GST/HST you paid on fuel, repairs or rent, instalments, or an adjustment from your
   accountant. Attach the document or say where it is kept. You can also import a CSV file
   (**Download template** shows the columns). Choose **Accept** on each entry once it is checked.
4. Still on **Outside the app**, either enter your books' totals and choose **Mark reconciled**,
   or tick the box and choose **Confirm none** if everything is already in the app.
5. Open **Exceptions** and write a short note for each flagged entry, if there are any.
6. Back on **Worksheet**, tick **I reviewed these figures** and choose **Approve and lock**. This
   saves version 1 of the summary PDF and detail CSV and locks the period. Nothing is sent to the
   CRA.
7. File the return with the CRA (for example in My Business Account), or ask your accountant to.
   Copy the figures from the Worksheet tab or the Summary PDF.
8. On **Filing and payment**, choose **Record filing** with the date, how you filed and the CRA
   confirmation number. When you pay the balance (or receive a refund), record that too.

### Files for your accountant

At the top of each return: **Summary PDF**, **Detail CSV** and **Evidence package** (a ZIP with
both files, every attached document and an index). Before approval they are marked
"PREVIEW - NOT FILED".

### Mistakes

- **Approved but not filed yet:** an Administrator can open **Filing and payment** and choose
  **Unlock** with a reason. The old version stays in the history. Approving again makes version 2.
- **Already filed:** the app never changes a filed return. A later credit note is reported in the
  period it is issued. The **Previously reported** tab links it to the period where the original
  was reported. If a filed return itself was wrong, your accountant amends it with the CRA.
- **Wrong filing record:** use **Correct the filing record** with a reason.

## Fleet comparison

**Reports → Fleet comparison** shows one row per truck, your own trucks first, then each broker's,
with a subtotal for each group and a total. Archived trucks are included.

- **Work in the period** lists tickets by their service date. **Money as of** decides which
  invoices, payments and driver or broker payments count. For example, last month's work as of
  today shows everything paid since.
- **Money moved in the period** lists what was invoiced, received and paid out in the period, by
  the date it happened.
- Filter by trucks (mine or brokered), status (active or archived) and customer.

Money is matched ticket by ticket. An invoice that covers two trucks is never split by guesswork.
The **Check against company totals** table below shows each figure added up from the truck rows
and worked out from the company's own records. Every difference should be 0. Choose a truck to see
its own page. **Download CSV** gives the same rows, totals and checks, each row stating its date basis.

People without billing rights, such as office clerks, see tickets and quantities only: no money on
screen or in the download.

## Exports and history

- **Settings → Exports:** choose who may download financial files (reports, aging, GST/HST CSVs):
  anyone who can see the report, or Administrators only. **Download company data (ZIP)** saves
  every record of your company as CSV files, with a list of what is inside. Use it for your own
  records or to move to other software. PDFs and attachments are in the backup, not in this ZIP.
- **Reports → Audit history** and **Settings → History** show who changed what, and when. Filter by
  person, kind of record and dates, and download it as CSV.

## Where the data is

Docker keeps the data in storage areas, called volumes, on this computer:

- `haulage_pgdata` holds the database;
- `haulage_files` holds attached photos and PDFs, scanned tickets, and company logos;
- `haulage_secrets` holds the key that encrypts each company's Anthropic API key. It is not in
  backups, on purpose.

They survive stopping, restarting and rebooting the computer.

> **Warning: deletes everything.** `docker compose down -v` deletes all of them. That removes
> **every company, including your real one**, and all attachments. There is no undo. Never run it
> unless you have a backup and really mean to start from nothing.

## For developers

<details>
<summary>Run with Node instead of Docker, and run the tests</summary>

Requirements: Node.js 26, and Docker for PostgreSQL.

```powershell
copy .env.example .env.local
npm ci
docker compose up -d db
npm run db:migrate
npm run db:seed-demo
npm run dev            # http://localhost:3000
npm run worker         # scan reader, in a second window (reads with each company's own API key)
```

Checks:

```powershell
npm run typecheck
npm run lint
npm run format:check
npm test               # unit and database tests (uses the haulage_test database)
npm run build
npx playwright install chromium
npm run e2e            # browser tests on port 3100 (uses the haulage_e2e database)
```

The tests use only made-up data. Screenshots at 1440, 1024, 768 and 390 px in both themes are written
to `test-results/screenshots`.

Monitoring: `npm run ops:check` prints the database, migration, backup, scan worker and open-exception status
and exits with code 1 if something needs attention. `GET /api/ops/status` returns the same as JSON
when the `OPS_TOKEN` setting (24 characters or more) is set and sent as a Bearer token. It answers
404 when the setting is not set.

`infra/` holds a Terraform plan for AWS staging and production, with monitoring. It has not been
applied. See `infra/README.md` and `infra/RUNBOOK.md` (deploy, monitoring, restore, rollback and
monthly cost assumptions).

</details>

See [STATUS.md](STATUS.md) for what v0.1 to v1.1 cover, [LAUNCH-READINESS.md](LAUNCH-READINESS.md)
for what is checked and what still needs people, and [ASSUMPTIONS.md](ASSUMPTIONS.md) for the
decisions made along the way.
