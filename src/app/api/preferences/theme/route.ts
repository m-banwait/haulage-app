import { NextResponse } from "next/server";
import { setThemePreference } from "@/domain/users";
import { getSession, isThemeChoice, THEME_COOKIE } from "@/server/session";

/** Saves Light / Dark / System. Signed-in users keep the choice across devices. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { theme?: unknown } | null;
  if (!body || !isThemeChoice(body.theme)) {
    return NextResponse.json({ ok: false, message: "Choose Light, Dark or System." }, { status: 400 });
  }
  const session = await getSession();
  if (session) await setThemePreference(session.user.id, body.theme);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(THEME_COOKIE, body.theme, {
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
    sameSite: "lax",
    httpOnly: false,
    secure: req.url.startsWith("https://"),
  });
  return res;
}
