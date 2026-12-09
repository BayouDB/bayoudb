# BayouDB product site

Static HTML and CSS, independent of the control plane. Serve this directory as the web root (or under a path prefix); no build or backend is required.

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory apps/site
```

Open <http://127.0.0.1:4173/> from the same machine. `/docs/` is intentionally blank, unlinked, and marked `noindex` until the separate documentation work.
