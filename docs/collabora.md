# Document editor (Collabora Online)

Raven Drive can open and change Word, Excel and PowerPoint files (docx, xlsx, pptx, odt, ods, odp, doc, xls, ppt, rtf and csv) with Collabora Online, which is built on LibreOffice (MPL 2.0). The editor runs as its own container next to the app. None of its code is part of this repository. The app talks to it over the WOPI protocol and only the app can reach the files.

Without `COLLABORA_URL` nothing changes: there is no Edit button, no New menu and the editor routes answer 404.

## Settings in the app

| Setting | What it is |
| --- | --- |
| `COLLABORA_URL` | The address the browser uses to reach the editor, for example `https://editor.example.com`. The page may embed exactly this address (Content-Security-Policy), and `http://localhost` in development. |
| `COLLABORA_INTERNAL_URL` | Optional. The address the app's server uses to reach the editor (for example `http://collabora:9980` inside a private network). Defaults to `COLLABORA_URL`. |
| `COLLABORA_ALLOW_UNSIGNED_CALLS` | Optional, for trials only, off by default. Accepts the editor's calls even though it publishes no proof key. See "Proof key". |

`COLLABORA_URL` is also read when the app is built, because the page's security headers (the address the page may embed) are made then. Set it for the build as well as for the running app.

The editor runs on an address of its own, never the app's: `COLLABORA_URL` must be a different origin from the app (its own host name, for example `editor.example.com`). Its frame keeps the editor's scripts and storage apart from the app only when the origins differ.

The editor must be able to reach the app at `NEXT_PUBLIC_BASE_URL` to read and save files.

## Run the editor

```bash
docker run -d --name collabora --restart unless-stopped \
  -p 127.0.0.1:9980:9980 \
  -e "aliasgroup1=https://app.example.com:443" \
  -e "server_name=editor.example.com" \
  -e "extra_params=--o:ssl.enable=false --o:ssl.termination=true" \
  --memory 2g --cap-add MKNOD \
  collabora/code
```

- `aliasgroup1`: the address of the app (scheme, host and port), the only host the editor may fetch files from. Add `aliasgroup2` and so on for more.
- `server_name`: the public host name of the editor, as the browser sees it.
- `ssl.enable=false` and `ssl.termination=true`: the editor speaks plain HTTP and a reverse proxy in front of it (nginx, Caddy, a load balancer) provides TLS. The proxy must pass WebSocket traffic.
- Proof key: the editor signs every call with a key it publishes at `/hosting/discovery`, and the app checks that signature on every call. If `COLLABORA_URL` is set and the editor publishes no key, every call is refused. Only for a trial, set `COLLABORA_ALLOW_UNSIGNED_CALLS=true` to accept unsigned calls; never in production. Do not strip the `X-WOPI-Proof`, `X-WOPI-ProofOld` and `X-WOPI-Timestamp` headers in the proxy.
- Memory: plan on about 2 GB for the container plus around 100 MB for each open document. Raise `--memory` for more people editing at once.

## Good to know

- The editor puts its access token in the address of its calls to the app (`?access_token=...`). A proxy, load balancer or log in front of the app must not keep those addresses, or they hold a token that works until it expires (about ten hours) or the person signs out. Strip or mask the query string of `/api/wopi/` in access logs.
- Raven Drive has no read-only role yet. Everybody who can open a file can change it; the token and every call are already ready for a reader, but no person is a reader today.
- The editor runs in a sandboxed frame that allows scripts, forms, pop-ups for printing, dialogs and downloads, and nothing else.

## Check that it works

```bash
curl -fsS http://127.0.0.1:9980/hosting/discovery | head -c 300
curl -fsS http://127.0.0.1:9980/ | grep -i "OK"
```

The first answers with an XML document that lists the file types and the proof key. The second answers `OK`. Use either as the container health check.

## Free and paid editions

The `collabora/code` image is the free edition for trials and small teams. It limits the number of documents and connections, and it has no support. Collabora Online from Collabora Productivity is the paid edition: it brings support, long-term releases and no such limits. See https://www.collaboraoffice.com/ for plans.

## Trial without the real drive

`apps/web/scripts/drive-stand-in.mjs` is a stand-in for the drive with made-up files. Start it with `node scripts/drive-stand-in.mjs` from `apps/web`, put the settings it prints into the app's environment, and open a made-up document in the editor.
