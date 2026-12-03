# ghcr-ipv6-proxy

A small Cloudflare Worker that lets IPv6-only hosts pull images from `ghcr.io`, public or private.

`ghcr.io` has no AAAA record, so a server without IPv4 cannot reach it. Its blob host
(`pkg-containers.githubusercontent.com`) does have one. The Worker answers the Docker registry API at a hostname
you choose (Cloudflare has AAAA everywhere):

- `/v2/`, manifests and the token exchange are fetched from `ghcr.io` by the Worker, using a GitHub token it holds.
- Blob requests are a `307` to a signed URL on the blob host. Docker follows that redirect itself, so no layer bytes pass through the Worker and the credentials never reach the blob host.

It is **pull-only** (GET and HEAD) and serves **only the repositories you list**.

```
docker (IPv6 only) --> registry.example.com (Worker) --> ghcr.io        manifests, tokens
        \----------------------------------------------> pkg-containers.githubusercontent.com   blobs (redirect)
```

## Deploy

1. Clone, `npm ci`.
2. Pick a hostname on a zone in your Cloudflare account and uncomment `routes` in `wrangler.toml` (a custom domain creates the DNS record).
3. Set the secrets:

   ```sh
   npx wrangler secret put PROXY_USER        # what `docker login` uses
   npx wrangler secret put PROXY_PASSWORD    # openssl rand -hex 24
   npx wrangler secret put GHCR_USER         # your GitHub username
   npx wrangler secret put GHCR_TOKEN        # a classic PAT with read:packages (ghcr does not accept fine-grained tokens)
   npx wrangler secret put ALLOWED_REPOS     # e.g. your-org/image-a,your-org/image-b
   ```

   `ALLOWED_REPOS` can instead be a `[vars]` entry in `wrangler.toml`.
4. `npx wrangler deploy`.

## Use

```sh
docker login registry.example.com -u <PROXY_USER>
docker pull registry.example.com/your-org/image-a:v1.2.3
```

In a compose file, use `registry.example.com/your-org/image-a:v1.2.3` as the image.

## Limits

- Pull only. Pushing still goes to `ghcr.io` directly (CI usually has IPv4).
- Only exact repository names in `ALLOWED_REPOS` are reachable; everything else is `404` without contacting GitHub.
- One shared GitHub token reads every allowed repository, so give it `read:packages` and nothing else.
- Each pull costs a few Worker invocations (manifest requests and token exchanges). Layer downloads do not.
- Basic auth credentials are compared in constant time. Use a long random `PROXY_PASSWORD`.

## Develop

```sh
npm test         # vitest, upstream mocked
npm run typecheck
npm run dev      # wrangler dev
```

The unit tests cover auth, the allowlist, token reuse and the redirect passthrough. The Docker handshake itself is only proven live.

## License

[MIT](LICENSE)
