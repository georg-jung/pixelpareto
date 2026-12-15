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

## GitHub Pages (production: https://pixelpareto.gjung.com/)

Configured in the repository settings: Pages source **GitHub Actions**,
custom domain `pixelpareto.gjung.com` (HTTPS enforced), and the
`github-pages` environment only accepts deployments from `main`.

`.github/workflows/pages.yml` deploys automatically when the CI workflow
succeeds for a push to `main`, checking out exactly the commit that passed;
it can also be run manually (Actions → **Deploy to GitHub Pages**). It builds
the WASM modules, generates third-party notices and publishes `web/dist`. No
`CNAME` file is needed for Actions-based Pages. The same build also works
under a project subpath (`https://<user>.github.io/pixelpareto/`) because all
asset URLs are relative.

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
