# One deployment, every shop: tenant from the subdomain

## Onboarding a new shop

1. Platform console → Tenants → Add. Enter the subdomain (e.g. `acme`), plan and the first admin's email + password.
2. Give the customer `https://acme.inflix.uk` and their admin login. Done.

No Cloudflare, Coolify or env change per shop. That relies on three one-off things:

- Cloudflare: wildcard `*.inflix.uk` A record (proxied) to the server.
- Coolify: wildcard domain on the POS **frontend** app (`*.inflix.uk`).
- POS backend env (below), set once.

## How a request finds its shop

| Request | Shop |
|---|---|
| Browser on `https://acme.inflix.uk` calls the API (any host) | `Origin` → `acme` |
| Request sent to `acme.inflix.uk` itself (no Origin) | `Host` → `acme` |
| Server-to-server (Next.js route handlers) | `X-Tenant-Id: acme` (must match Origin/Host if those exist) |
| `www.acme.inflix.uk` | `acme` |
| localhost / no subdomain | `TENANT_ID` env (dev only, default `default`) |

Then `src/middleware/tenantResolver.js` checks the shop against the platform DB
(`inflix_master.tenants`, matched on `tenantSubdomain` or `tenantId`, cached 60s):

- unknown shop → `404 { code: "TENANT_NOT_FOUND" }`. Nothing runs, no empty `tenant_<x>` DB is created.
- suspended shop → login and every authenticated call return `403 TENANT_SUSPENDED` (platform admins excepted).
- known shop → all queries go to DB `tenant_<shop>` (one cached connection handle per shop via `useDb`).

Shops created before the platform console (no master record) keep working while
`TENANT_STRICT` is off, as long as their DB has users. Run `npm run tenants:audit` to list
them, register them in the platform console, then set `TENANT_STRICT=true`.

Login tokens now carry the shop (`tid`). A token from shop A is rejected on shop B,
and the user cache is per shop. Older tokens without `tid` still work until they expire,
but the user is looked up in the requesting shop's DB, so they cannot cross shops either.

Platform entitlements, usage events and the "open as user" handoff now use the request's
shop instead of the `TENANT_ID` env var.

## Env vars (POS backend)

| Var | Value | Notes |
|---|---|---|
| `MONGODB_URI` | cluster URI | same cluster as the platform |
| `JWT_SECRET` | secret | |
| `TENANT_URL_DOMAIN` | `inflix.uk` | default `inflix.uk` |
| `MASTER_DB_NAME` | `inflix_master` | default |
| `TENANT_STRICT` | `false` → `true` later | see above |
| `RESERVED_SUBDOMAINS` | optional | extra hostnames that are never shops. Built in: api, www, admin, platform, platformapi, console, app, posbackendapi, backend, … |
| `CORS_ORIGIN` | optional extra origins | every `https://*.TENANT_URL_DOMAIN` is allowed automatically |
| `PLATFORM_BASE_URL`, `PLATFORM_SHARED_SECRET` | optional | entitlements from the platform API |
| `TENANT_ID` | **remove in production** | dev fallback only |

## Env vars (POS frontend)

Only `NEXT_PUBLIC_API_URL` (the shared API, e.g. `https://posbackendapi.inflix.uk`). Nothing per shop.
