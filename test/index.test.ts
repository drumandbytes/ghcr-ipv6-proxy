import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { resetTokenCache, type Env } from "../index";

const env: Env = {
  PROXY_USER: "vm",
  PROXY_PASSWORD: "pw",
  GHCR_USER: "gh-user",
  GHCR_TOKEN: "gh-pat",
  ALLOWED_REPOS: "acme/app-b,acme/app-a",
};
const AUTH = { authorization: `Basic ${btoa("vm:pw")}` };
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://registry.test${path}`, init), env);

type Upstream = (url: string, init?: RequestInit) => Response;
function stubFetch(handler: Upstream) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal("fetch", fn);
  return fn;
}

beforeEach(() => {
  resetTokenCache();
  vi.unstubAllGlobals();
});

describe("auth", () => {
  it("challenges /v2/ with Basic and never calls upstream", async () => {
    const f = stubFetch(() => new Response("x"));
    const res = await call("/v2/");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Basic realm="ghcr-proxy"');
    expect(f).not.toHaveBeenCalled();
  });

  it("accepts the right credentials on /v2/", async () => {
    const res = await call("/v2/", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("docker-distribution-api-version")).toBe("registry/2.0");
  });

  it("rejects wrong credentials on a manifest", async () => {
    const f = stubFetch(() => new Response("x"));
    const res = await call("/v2/acme/app-a/manifests/v1", { headers: { authorization: `Basic ${btoa("vm:nope")}` } });
    expect(res.status).toBe(401);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("configuration", () => {
  it("answers 500 for every route while a secret is missing, even for the literal undefined:undefined login", async () => {
    const f = stubFetch(() => new Response("x"));
    const res = await worker.fetch(
      new Request("https://registry.test/v2/", { headers: { authorization: `Basic ${btoa("undefined:undefined")}` } }),
      { ...env, PROXY_USER: undefined, PROXY_PASSWORD: undefined } as unknown as Env,
    );
    expect(res.status).toBe(500);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("rate limiting", () => {
  it("answers 429 when the limiter says no, keyed by client IP, before any auth or upstream call", async () => {
    const f = stubFetch(() => new Response("x"));
    const limit = vi.fn(async () => ({ success: false }));
    const res = await worker.fetch(
      new Request("https://registry.test/v2/", { headers: { ...AUTH, "cf-connecting-ip": "203.0.113.9" } }),
      { ...env, LIMITER: { limit } },
    );
    expect(res.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: "203.0.113.9" });
    expect(f).not.toHaveBeenCalled();
  });

  it("serves normally while the limiter allows or is not bound", async () => {
    const allow = { limit: async () => ({ success: true }) };
    const req = () => new Request("https://registry.test/v2/", { headers: AUTH });
    expect((await worker.fetch(req(), { ...env, LIMITER: allow })).status).toBe(200);
    expect((await worker.fetch(req(), env)).status).toBe(200);
  });
});

describe("routing", () => {
  it("refuses writes", async () => {
    expect((await call("/v2/acme/app-a/manifests/v1", { method: "PUT", headers: AUTH })).status).toBe(405);
  });

  it("404s repositories outside the allowlist without a token request", async () => {
    const f = stubFetch(() => new Response("x"));
    expect((await call("/v2/acme/secret/manifests/v1", { headers: AUTH })).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });

  it("404s anything but manifests and blobs", async () => {
    expect((await call("/v2/acme/app-a/tags/list", { headers: AUTH })).status).toBe(404);
  });
});

describe("proxying", () => {
  const manifest = JSON.stringify({ schemaVersion: 2 });

  it("fetches a pull token, forwards Accept and returns the manifest with its digest", async () => {
    const f = stubFetch((url) =>
      url.startsWith("https://ghcr.io/token")
        ? Response.json({ token: "bearer-1" })
        : new Response(manifest, { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json", "docker-content-digest": "sha256:abc" } }),
    );
    const res = await call("/v2/acme/app-a/manifests/v0.3.0", { headers: { ...AUTH, accept: "application/vnd.oci.image.manifest.v1+json" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(manifest);
    expect(res.headers.get("docker-content-digest")).toBe("sha256:abc");

    const [tokenUrl, tokenInit] = f.mock.calls[0];
    expect(tokenUrl).toBe("https://ghcr.io/token?service=ghcr.io&scope=repository%3Aacme%2Fapp-a%3Apull");
    expect((tokenInit?.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("gh-user:gh-pat")}`);
    const [url, init] = f.mock.calls[1];
    expect(url).toBe("https://ghcr.io/v2/acme/app-a/manifests/v0.3.0");
    expect((init?.headers as Headers).get("authorization")).toBe("Bearer bearer-1");
    expect((init?.headers as Headers).get("accept")).toBe("application/vnd.oci.image.manifest.v1+json");
    expect(init?.redirect).toBe("manual");
  });

  it("passes a blob redirect through without following it and without leaking credentials", async () => {
    stubFetch((url) =>
      url.startsWith("https://ghcr.io/token")
        ? Response.json({ token: "t" })
        : new Response(null, { status: 307, headers: { location: "https://pkg-containers.githubusercontent.com/signed?x=1" } }),
    );
    const res = await call("/v2/acme/app-b/blobs/sha256:def", { headers: AUTH });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://pkg-containers.githubusercontent.com/signed?x=1");
    expect(await res.text()).toBe("");
  });

  it("reuses the token for the same repository", async () => {
    const f = stubFetch((url) => (url.startsWith("https://ghcr.io/token") ? Response.json({ token: "t" }) : new Response("{}")));
    await call("/v2/acme/app-a/manifests/a", { headers: AUTH });
    await call("/v2/acme/app-a/manifests/b", { headers: AUTH });
    expect(f.mock.calls.filter(([u]) => u.startsWith("https://ghcr.io/token"))).toHaveLength(1);
  });

  it("answers 502 when ghcr refuses the token request", async () => {
    stubFetch(() => new Response("denied", { status: 401 }));
    expect((await call("/v2/acme/app-a/manifests/a", { headers: AUTH })).status).toBe(502);
  });

  it("passes upstream errors such as 404 straight through", async () => {
    stubFetch((url) => (url.startsWith("https://ghcr.io/token") ? Response.json({ token: "t" }) : new Response("{}", { status: 404 })));
    expect((await call("/v2/acme/app-a/manifests/missing", { headers: AUTH })).status).toBe(404);
  });
});
