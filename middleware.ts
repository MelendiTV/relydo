import {
  NextRequest,
  NextResponse,
} from "next/server";

export function middleware(
  request: NextRequest
) {
  const host =
    request.headers
      .get("host")
      ?.toLowerCase() || "";

  const pathname =
    request.nextUrl.pathname;

  if (/^\/api\/(?:admin\/claims\/resolve|change-orders|checkout|customer\/(?:cancel-job|referral-credit)|mobile\/payment-methods|payments\/release|provider\/screening|stripe)(?:\/|$)/.test(pathname)
    && !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    return NextResponse.json({ error: "Stripe Sandbox required." }, { status: 503 });
  }

  const esAdminSubdomain =
    host ===
      "admin.relydo.co" ||
    host.startsWith(
      "admin.relydo.co:"
    );

  if (esAdminSubdomain) {
    if (pathname === "/") {
      const url =
        request.nextUrl.clone();

      url.pathname =
        "/login-admin";

      return NextResponse.redirect(
        url
      );
    }

    const rutaPermitida =
      pathname.startsWith(
        "/login-admin"
      ) ||
      pathname.startsWith(
        "/admin"
      ) ||
      pathname.startsWith(
        "/api/"
      ) ||
      pathname.startsWith(
        "/_next/"
      ) ||
      pathname.startsWith(
        "/icons/"
      ) ||
      pathname.startsWith(
        "/images/"
      ) ||
      pathname ===
        "/favicon.ico" ||
      pathname ===
        "/manifest.json";

    if (!rutaPermitida) {
      const url =
        request.nextUrl.clone();

      url.pathname =
        "/login-admin";

      return NextResponse.redirect(
        url
      );
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};