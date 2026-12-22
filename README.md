# Haulage app — v0.5

Office software for a haulage company: company and GST/HST setup, fleet, drivers, brokers, customers,
manual workslips (tickets), review and approval, invoicing with HST, PDFs and credit notes, customer
receipts applied ticket by ticket, with statements and aging, and driver and broker bills with their
invoices and input tax credits, and GST/HST returns with period close. If you file GST/HST in
QuickBooks Online or other software, return preparation can be turned off and the app keeps only
the GST/HST reports.

Everything runs on this computer only. Nothing is sent to the internet.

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
| Install a new version I give you (data is kept) | `docker compose up -d --build` |
| Back up everything | `docker compose run --rm backup` |
| Reset the demo company only | `docker compose run --rm reset-demo` |
| See what the app is doing if something goes wrong | `docker compose logs app --tail 50` |

**Back up** saves two files in the `backups` folder, both named with the date and time (UTC):

- a `.dump` file holds the database, with all companies;
- a `-files.tar.gz` file holds attached photos and PDFs.

Keep each pair together. Copy them somewhere safe, such as a USB drive. Restoring from a backup is
part of v1.0. Until then, ask for help if you ever need to restore.

**Reset the demo company** reloads Ridgeline Haulage (Demo) Ltd. with fresh sample data. It never
touches any other company. The database itself refuses to delete a company that is not the demo.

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

## Where the data is

Docker keeps the data in two storage areas, called volumes, on this computer:

- `haulage_pgdata` holds the database;
- `haulage_files` holds attached photos and PDFs, and company logos.

Both survive stopping, restarting and rebooting the computer.

> **Warning: deletes everything.** `docker compose down -v` deletes both volumes. That removes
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

`infra/` holds a Terraform plan for an AWS staging environment. It has not been applied. See
`infra/README.md`.

</details>

See [STATUS.md](STATUS.md) for what v0.1 to v0.5 cover, and [ASSUMPTIONS.md](ASSUMPTIONS.md) for the
decisions made along the way.
