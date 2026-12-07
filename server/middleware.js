// Only the edge can see the HttpOnly session cookie. Neither response contains
// account data. The signed token is still validated exclusively by the API.
export function middleware({request, next, rewrite}) {
  const url = new URL(request.url);
  // The platform can treat the "/" matcher as a prefix.
  if (!["/", "/index.html", "/first-visit.html", "/shell-guest"].includes(url.pathname)) return next();
  const hasSession = /(?:^|;\s*)ps5s=([^;]+)/.test(request.headers.get("Cookie") || "");
  if (url.pathname === "/shell-guest") {
    return new Response(null, {status: 204, headers: {
      "X-PSStats-Guest": hasSession ? "0" : "1",
      "Cache-Control": hasSession ? "private, no-store" : "private, max-age=300, must-revalidate",
      "Vary": "Cookie"
    }});
  }
  // Strict cookies may be withheld on an incoming cross-site link. Confirm
  // those visits from the document's own origin, as for cached navigations.
  const site = request.headers.get("Sec-Fetch-Site");
  if (!hasSession && ["none", "same-site", "same-origin"].includes(site)) {
    return url.pathname === "/first-visit.html" ? next() : rewrite("/first-visit.html");
  }
  if (url.pathname === "/first-visit.html") return rewrite("/shell.html");
  return next();
}

export const config = {matcher: ["/", "/index.html", "/first-visit.html", "/shell-guest"]};
