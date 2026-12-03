// Pull-only proxy in front of ghcr.io for hosts that have no IPv4 route: ghcr.io has no AAAA
// record, but its blob host (pkg-containers.githubusercontent.com) does. Manifests and tokens go through
// this Worker; blobs are a 307 to a signed URL on the blob host, which the client follows itself, so no
// image bytes pass through here.
export interface Env {
  PROXY_USER: string;
  PROXY_PASSWORD: string;
  GHCR_USER: string;
  GHCR_TOKEN: string;
  ALLOWED_REPOS: string;
  // optional Workers Rate Limiting binding, see wrangler.toml
  LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
}

const GHCR = "https://ghcr.io";
const PASS_REQUEST = ["accept", "range", "if-none-match"];
const PASS_RESPONSE = ["content-type", "content-length", "content-range", "docker-content-digest", "etag", "location"];

export function timingSafeEqual(a: string, b: string): boolean {
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  }
  return mismatch === 0;
}

// Fail closed: with unset secrets the expected login would be `undefined:undefined`.
function configured(env: Env): boolean {
  return Boolean(env.PROXY_USER && env.PROXY_PASSWORD && env.GHCR_USER && env.GHCR_TOKEN);
}

function authorized(req: Request, env: Env): boolean {
  const expected = `Basic ${btoa(`${env.PROXY_USER}:${env.PROXY_PASSWORD}`)}`;
  return timingSafeEqual(req.headers.get("authorization") ?? "", expected);
}

const challenge = () =>
  new Response(JSON.stringify({ errors: [{ code: "UNAUTHORIZED", message: "authentication required" }] }), {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="ghcr-proxy"', "content-type": "application/json" },
  });

// ghcr bearer tokens per repository, kept for 50 s inside one isolate.
const tokens = new Map<string, { token: string; expires: number }>();

export function resetTokenCache(): void {
  tokens.clear();
}

async function ghcrToken(repo: string, env: Env): Promise<string | null> {
  const hit = tokens.get(repo);
  if (hit && hit.expires > Date.now()) return hit.token;
  const res = await fetch(`${GHCR}/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${repo}:pull`)}`, {
    headers: { authorization: `Basic ${btoa(`${env.GHCR_USER}:${env.GHCR_TOKEN}`)}` },
  });
  if (!res.ok) return null;
  const { token } = (await res.json()) as { token?: string };
  if (!token) return null;
  tokens.set(repo, { token, expires: Date.now() + 50_000 });
  return token;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    const { pathname } = new URL(req.url);
    if (!configured(env)) return new Response("proxy secrets are not set", { status: 500 });
    // Per client IP and Cloudflare location, approximate: blunts password guessing, not a hard cap.
    if (env.LIMITER && !(await env.LIMITER.limit({ key: req.headers.get("cf-connecting-ip") ?? "unknown" })).success) {
      return new Response("rate limited", { status: 429, headers: { "retry-after": "10" } });
    }

    if (pathname === "/v2/" || pathname === "/v2") {
      if (!authorized(req, env)) return challenge();
      return new Response("{}", { headers: { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0" } });
    }

    const m = pathname.match(/^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/);
    if (!m) return new Response("not found", { status: 404 });
    if (!authorized(req, env)) return challenge();
    const [, repo, kind, ref] = m;
    if (!(env.ALLOWED_REPOS ?? "").split(",").map((r) => r.trim()).includes(repo)) return new Response("not found", { status: 404 });

    const token = await ghcrToken(repo, env);
    if (!token) return new Response("upstream auth failed", { status: 502 });

    const headers = new Headers({ authorization: `Bearer ${token}` });
    for (const h of PASS_REQUEST) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }
    const upstream = await fetch(`${GHCR}/v2/${repo}/${kind}/${ref}`, { method: req.method, headers, redirect: "manual" });

    const out = new Headers();
    for (const h of PASS_RESPONSE) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    // 3xx: hand the signed blob URL back untouched (the client does not send our credentials there).
    return new Response(upstream.status >= 300 && upstream.status < 400 ? null : upstream.body, { status: upstream.status, headers: out });
  },
};
