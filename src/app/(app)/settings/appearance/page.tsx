import { ThemeSwitch } from "@/components/shell-client";
import { PageHeader } from "@/components/ui";
import { requireViewer } from "@/server/session";

export const metadata = { title: "Appearance" };

export default async function AppearancePage() {
  const viewer = await requireViewer();
  return (
    <>
      <PageHeader
        title="Appearance"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Choose how the app looks on every device you sign in from."
      />
      <div className="card" style={{ maxWidth: 720 }}>
        <h2>Colour theme</h2>
        <ThemeSwitch initial={viewer.theme} />
        <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
          <li>
            <strong>Light</strong> is the default: white workspace, cool grey background.
          </li>
          <li>
            <strong>Dark</strong> uses deep navy surfaces and lighter blue controls.
          </li>
          <li>
            <strong>System</strong> follows your computer or phone setting and changes when it does.
          </li>
        </ul>
        <p className="meta">
          Your choice is saved to your account, so it follows you to other devices. Changing it never clears a
          form you are filling in. Printed pages always use white paper and dark text.
        </p>
      </div>
    </>
  );
}
