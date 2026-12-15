# Deployment

PixelPareto is a static site: `web/dist/` after `make build`. It needs no
server-side code, sets no cookies and makes no third-party requests. All
asset URLs are relative (`base: './'`), so it works at a domain root and
under a subpath such as `https://georg-jung.github.io/pixelpareto/`.

Requirements for the host:

- Serve `.wasm` as `application/wasm` (GitHub Pages and Cloudflare do), so
  `WebAssembly.instantiateStreaming` works; the app falls back to
  `instantiate` otherwise.
- HTTPS (the File System Access API and workers need a secure context).
- No special headers are needed (the app does not use SharedArrayBuffer, so
  no COOP/COEP).

## GitHub Pages

1. Repository Settings → Pages → Source: **GitHub Actions** (one-time).
2. Actions → **Deploy to GitHub Pages** → *Run workflow* (manual by design).

The workflow builds the WASM module, generates third-party notices and
publishes `web/dist`.

## Cloudflare Workers (static assets)

```bash
make build
npx wrangler deploy --assets=web/dist --name pixelpareto --compatibility-date=2026-12-01
```

or, with a `wrangler.toml` (not committed, choose your own name/route):

```toml
name = "pixelpareto"
compatibility_date = "2026-12-01"
[assets]
directory = "./web/dist"
```

Cloudflare Pages works the same way: build command `make build`, output
directory `web/dist`.

## Source availability (AGPL-3.0)

The app links to its source code in the footer, including the exact commit
it was built from (injected at build time from `GITHUB_SHA` or
`git rev-parse HEAD`). If you deploy a modified version, publish your
modified source and make the footer link point to it (`web/vite.config.ts`).
Third-party notices are served at `third-party-licenses.html`.
