# Haulage app — v0.3

Office software for a haulage company: company and GST/HST setup, fleet, drivers, brokers, customers,
manual workslips (tickets), review and approval, invoicing with HST, PDFs and credit notes, and
customer receipts applied ticket by ticket, with statements and aging. Driver and broker bills and the
GST/HST return arrive in later versions.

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
| admin@demo.test | haulage-demo | Everything, including settings, rates, invoices and receipts |
| reviewer@demo.test | haulage-demo | Enter, review and approve tickets. Cannot see rates, invoices or receipts. |
| clerk@demo.test | haulage-demo | Enter tickets and save drafts. Cannot approve, or see rates, invoices or receipts. |

The demo company comes with one issued invoice (INV-1001, for Bluewater Paving), one draft (for
Stonebridge Aggregates), and one receipt (RC-1001). The receipt pays part of INV-1001 and leaves
$25.00 not yet applied.

If you installed the app before v0.3, the demo has no receipt yet. Run
`docker compose run --rm reset-demo` to reload the demo with it. This also removes anything you
added to the demo company yourself, such as test tickets or trucks.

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

**GST/HST → Sales tax register** lists the HST on every invoice and credit note, by reporting period.
It also lists HST on money a customer paid before the work was invoiced (see "Money paid in
advance" below). Choose **Export CSV** to give it to your accountant. Filing the return itself
arrives in v0.5.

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

See [STATUS.md](STATUS.md) for what v0.1, v0.2 and v0.3 cover, and [ASSUMPTIONS.md](ASSUMPTIONS.md) for the
decisions made along the way.
