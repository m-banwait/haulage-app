import "@fontsource-variable/inter";
import "./globals.css";
import type { Metadata, Viewport } from "next";
import Script from "next/script";
import type { ReactNode } from "react";
import { getThemeChoice } from "@/server/session";

export const metadata: Metadata = {
  title: { default: "Haulage", template: "%s · Haulage" },
  description: "Workslips, fleet and billing for a haulage company",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

/**
 * Applies System mode before the first paint and follows operating-system changes only while
 * System is chosen. Light and Dark are rendered by the server, so they never flash.
 */
const THEME_SCRIPT = `(function(){var d=document.documentElement,m=window.matchMedia('(prefers-color-scheme: dark)');
function a(){if(d.getAttribute('data-theme-choice')==='system'){d.setAttribute('data-theme',m.matches?'dark':'light');}}
a();m.addEventListener('change',a);window.__haulageApplyTheme=a;})();`;

export default async function RootLayout({ children }: { children: ReactNode }) {
  const choice = await getThemeChoice();
  return (
    <html
      lang="en-CA"
      data-theme-choice={choice}
      data-theme={choice === "system" ? undefined : choice}
      suppressHydrationWarning
    >
      <body>
        {children}
        <Script id="theme" strategy="beforeInteractive">
          {THEME_SCRIPT}
        </Script>
      </body>
    </html>
  );
}
