# Haulage app — v0.1

Office software for a haulage company: company and GST/HST setup, fleet, drivers, brokers, customers,
manual workslips (tickets), review and approval. Invoices, receipts and bills arrive in later versions.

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
| admin@demo.test | haulage-demo | Everything, including settings and rates |
| reviewer@demo.test | haulage-demo | Enter, review and approve tickets. Cannot see rates. |
| clerk@demo.test | haulage-demo | Enter tickets and save drafts. Cannot approve or see rates. |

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
choose **Remove logo**. Logos are saved with your attachments and included in backups.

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

See [STATUS.md](STATUS.md) for what v0.1 covers, and [ASSUMPTIONS.md](ASSUMPTIONS.md) for the
decisions made along the way.
