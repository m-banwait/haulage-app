import Link from "next/link";

export const metadata = { title: "Not found" };

/** Also shown for a record that belongs to another company (for example a copied link). */
export default function NotFound() {
  return (
    <main className="auth-page">
      <div className="card auth-card">
        <h1 style={{ fontSize: 24 }}>Not found</h1>
        <p className="muted">
          This page or record does not exist in the company you are working in. If someone sent you a link
          from another company, switch company with the selector at the top of the page and open the link
          again.
        </p>
        <div>
          <Link className="btn btn-primary" href="/">
            Back to Overview
          </Link>
        </div>
      </div>
    </main>
  );
}
