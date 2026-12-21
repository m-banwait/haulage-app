import { Truck } from "lucide-react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { signInAction } from "@/app/actions/session";
import { ActionForm, SubmitButton, TextField } from "@/components/forms";
import { getViewer } from "@/server/session";
import { readParams, type SearchParams } from "@/server/page";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({ searchParams }: { searchParams: SearchParams }) {
  if (await getViewer()) redirect("/");
  const params = await readParams(searchParams);
  const showDemo = process.env.SHOW_DEMO_LOGIN === "true";
  return (
    <main className="auth-page">
      <div className="card auth-card">
        <div className="row">
          <span className="brand-mark" aria-hidden>
            <Truck size={18} />
          </span>
          <h1 style={{ fontSize: 24 }}>Sign in to Haulage</h1>
        </div>
        <ActionForm action={signInAction} className="stack-form" aria-label="Sign in">
          <input type="hidden" name="next" value={params.next ?? ""} />
          <TextField name="email" label="Email" type="email" autoComplete="username" required autoFocus />
          <TextField
            name="password"
            label="Password"
            type="password"
            autoComplete="current-password"
            required
          />
          <div className="form-actions">
            <SubmitButton pendingLabel="Signing in…">Sign in</SubmitButton>
          </div>
        </ActionForm>
        <p className="meta">Accounts are created by your company administrator in Settings → Users.</p>
        {showDemo ? (
          <div className="notice info small">
            <div>
              <strong>Demo sign-in (Ridgeline Haulage (Demo) Ltd.)</strong>
              <div>admin@demo.test · reviewer@demo.test · clerk@demo.test</div>
              <div>Password for all three: haulage-demo</div>
            </div>
          </div>
        ) : null}
      </div>
    </main>
  );
}
