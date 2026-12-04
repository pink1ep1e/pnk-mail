import { NextRequest, NextResponse } from "next/server";
import { getServerPnkIdUrl, PNK_ID_CLIENT_ID, PNK_ID_URL } from "@/lib/id-auth";
import { getMailClientSecret } from "@/lib/mail-secrets";
import { applyActiveCookies, clearAuthCookies, listAccountsFromVault, readVaultFromRequest, sessionCookieOptions } from "@/lib/mail-session";
import { readAccountLink, sealAccountLink, type AccountLink } from "@/lib/together-account-link";

const together = process.env.PNK_TOGETHER_URL || "https://together.pnkgo.ru";
const callback = new URL("/api/auth/callback/pnk-id", together).href;
const addCookie = "pnk_mail_together_add";

function redirect(target: URL) {
  const res = NextResponse.redirect(target, 303);
  res.headers.set("Cache-Control", "private, no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

function returnToTogether(result: AccountLink) {
  const url = new URL("/api/auth/accounts/callback", together);
  url.searchParams.set("result", sealAccountLink(result));
  return redirect(url);
}

export async function GET(req: NextRequest) {
  const complete = req.nextUrl.searchParams.get("complete") === "1";
  const raw = complete ? req.cookies.get(addCookie)?.value ?? null : req.nextUrl.searchParams.get("request");
  const message = readAccountLink(raw);
  if (!message || !["sync", "switch", "logout", "add"].includes(message.kind) || (complete && message.kind !== "add")) {
    return new NextResponse(null, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const { state } = message;
  const vault = readVaultFromRequest(req);
  if (message.kind === "add" && !complete) {
    const url = new URL("/api/auth/start?kind=login&mode=add", process.env.NEXT_PUBLIC_MAIL_URL || "https://pnkmail.ru");
    const res = redirect(url);
    res.cookies.set(addCookie, raw!, sessionCookieOptions(20 * 60));
    return res;
  }
  if (message.kind === "sync") {
    const accounts = vault ? listAccountsFromVault(vault)
      .filter(({ id }) => Boolean(vault.accounts[id]?.refreshToken || vault.accounts[id]?.accessToken))
      .slice(0, 10)
      .map(({ id, name, email }) => ({ id: id.slice(0, 80), name: name.slice(0, 80), email: email.slice(0, 160) })) : [];
    return returnToTogether({ kind: "synced", state, accounts });
  }
  if (message.kind === "logout") {
    if (vault && !message.accountIds.some((id) => Object.hasOwn(vault.accounts, id))) {
      return returnToTogether({ kind: "unavailable", state });
    }
    const res = returnToTogether({ kind: "logged-out", state });
    clearAuthCookies(res, vault);
    res.cookies.set("pnk_mail_sso_guard", "1", { ...sessionCookieOptions(0), maxAge: undefined });
    return res;
  }
  const accountId = message.kind === "switch" ? message.accountId : complete ? vault?.activeId : undefined;
  if (!vault || !accountId || !Object.hasOwn(vault.accounts, accountId)) {
    return returnToTogether({ kind: "unavailable", state });
  }
  const account = vault.accounts[accountId];
  try {
    const response = await fetch(new URL("/api/auth/handoff", getServerPnkIdUrl()), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: PNK_ID_CLIENT_ID, client_secret: getMailClientSecret(),
        refresh_token: account.refreshToken || undefined, access_token: account.accessToken || undefined,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    const data = await response.json();
    const code = data.data?.code;
    if (!response.ok || typeof code !== "string" || !/^[\w-]{43}$/.test(code)) throw new Error("Handoff unavailable");
    const continuation = new URLSearchParams({ service: "together", redirect_uri: callback, state });
    const resume = new URL("/api/auth/resume", PNK_ID_URL);
    resume.search = new URLSearchParams({ code, next: "/api/auth/continue?" + continuation.toString() }).toString();
    const res = redirect(resume);
    applyActiveCookies(res, { ...vault, activeId: accountId });
    if (complete) res.cookies.set(addCookie, "", sessionCookieOptions(0));
    return res;
  } catch {
    return returnToTogether({ kind: "unavailable", state });
  }
}
