import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { requireViewer } from "@/server/session";

export const metadata = { title: "Welcome" };

export default async function WelcomePage() {
  const viewer = await requireViewer();
  if (viewer.active) redirect("/");
  return (
    <>
      <PageHeader title={`Welcome, ${viewer.name}`} subtitle="You are not a member of any company yet." />
      <div className="card" style={{ maxWidth: 680 }}>
        {viewer.canCreateCompanies ? (
          <>
            <h2>Set up your company</h2>
            <p className="muted">
              Create the company you will run in this app. You become its Administrator and can add people,
              customers, drivers, brokers and trucks afterwards. A setup checklist guides you through the
              rest.
            </p>
            <div>
              <Link href="/companies/new" className="btn btn-primary">
                Create a company
              </Link>
            </div>
          </>
        ) : (
          <>
            <h2>Ask for access</h2>
            <p className="muted">
              An administrator of your company can add you in Settings → Users. Sign out and back in
              afterwards.
            </p>
          </>
        )}
      </div>
    </>
  );
}
