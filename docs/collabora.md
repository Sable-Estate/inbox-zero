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

The maker's `collabora/code` image publishes no proof key on its own, so the app refuses its calls, and it opens a welcome window and a tour over the first document. Build the image in `docker/editor` instead: it is the maker's image at a fixed version and digest plus a start step that writes the proof key. See "Proof key" and "Welcome window and tour".

```bash
docker build -t raven-editor docker/editor
```

```bash
docker run -d --name collabora --restart unless-stopped \
  -p 127.0.0.1:9980:9980 \
  -e "aliasgroup1=https://app.example.com:443" \
  -e "server_name=editor.example.com" \
  -e "extra_params=--o:ssl.enable=false --o:ssl.termination=true --o:welcome.onboarding.enable=false" \
  --memory 2g --cap-add MKNOD \
  -e "EDITOR_PROOF_KEY=$(awk '{printf "%s\\n", $0}' proof_key.pem)" \
  raven-editor
```

- `aliasgroup1`: the address of the app (scheme, host and port), the only host the editor may fetch files from. Add `aliasgroup2` and so on for more.
- `server_name`: the public host name of the editor, as the browser sees it.
- `ssl.enable=false` and `ssl.termination=true`: the editor speaks plain HTTP and a reverse proxy in front of it (nginx, Caddy, a load balancer) provides TLS. The proxy must pass WebSocket traffic.
- Proof key: the editor signs every call with a key it publishes at `/hosting/discovery`, and the app checks that signature on every call. The image in `docker/editor` writes the key from `EDITOR_PROOF_KEY` (see "Proof key"). If `COLLABORA_URL` is set and the editor publishes no key, every call is refused. Only for a trial, set `COLLABORA_ALLOW_UNSIGNED_CALLS=true` to accept unsigned calls; never in production. Do not strip the `X-WOPI-Proof`, `X-WOPI-ProofOld` and `X-WOPI-Timestamp` headers in the proxy.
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

## Proof key

The key is an RSA private key in PEM form. Make one (no passphrase), keep the file private and out of any repository:

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out proof_key.pem
```

Set `EDITOR_PROOF_KEY` to its text. Line breaks may be real or written as `\n`, so a one-line setting works. The start step in `docker/editor/start.sh` checks the shape, writes `/etc/coolwsd/proof_key` (readable only by the server's user, which is also the user the image runs as) and starts the server with the image's own command. If the setting is missing or is not a PEM private key the container stops at once with one plain line and never prints the key. The key is not in any image layer; the image holds only an empty file for it. The base image has no shell, so the image carries a static busybox for the start step. Rotating the key means setting a new value and restarting; the app fetches the editor's key again when a signature does not match.

## Welcome window and tour

Measured on `collabora/code` 26.04.7.1.1 (coolwsd 26.04.7.1), with a made-up document:

- Tour: the real setting is `welcome.onboarding.enable` (coolwsd.xml, `welcome` > `onboarding` > `enable`). `--o:welcome.onboarding.enable=false` turns the page's `data-enable-onboarding-tour` to `false` and no tour opens. The name `onboarding_tour.enable` does not exist and is ignored.
- Welcome window: no setting of the free edition turns it off for everyone. `--o:welcome.enable=false` has no effect (the page keeps `data-auto-show-welcome="true"`). `--o:home_mode.enable=true` does switch it off but limits the server to 10 open documents and 20 connections at once, too few for a company. The `ui_defaults` form field drops unknown names, so `WSDWelcomeVersion` and `onboardingTourSeen` cannot be given that way. `UserSettings` in CheckFileInfo had no effect on this version.
- What works: the editor's page does not open the welcome window for a user it is told is a guest (`UserExtraInfo.is_guest`). CheckFileInfo sends `UserExtraInfo: { "is_guest": true }` for every person. In this version the flag is read in two places only: the welcome window, and the AI assistant (greeting by first name and "not available for guests"). The AI assistant is off in the free edition's defaults (`ai.enabled` is false), so nobody loses anything today. If you turn the AI assistant on, people would see it as unavailable; in that case remove the flag in `app/api/wopi/files/[fileId]/route.ts` and use the paid edition.
- Paid edition: Collabora Online from Collabora Productivity has no limit on documents and connections (see "Free and paid editions"), so home mode would be an option there; check the maker's documentation for the welcome message in your version.

## Railway

Use `docker/editor` as the service (Dockerfile path `docker/editor/Dockerfile`, build context `docker/editor`). Settings:

| Setting | Value |
| --- | --- |
| `aliasgroup1` | the app's address, for example `https://app.example.com:443` |
| `server_name` | the editor's public host name, for example `editor.example.com` |
| `extra_params` | `--o:ssl.enable=false --o:ssl.termination=true --o:welcome.onboarding.enable=false` (Railway terminates TLS) |
| `EDITOR_PROOF_KEY` | the PEM private key (see "Proof key") |
| Port | `9980` |
| Health check | `/hosting/discovery` |

Then set `COLLABORA_URL` in the app to the service's public address (its own host name, a different origin from the app).

Measured on Railway on 27 December 2026 with the maker's image and a made-up file host: it starts, opens docx, xlsx and pptx in under 2 seconds, saves, keeps documents apart from each other without extra rights (log: `adms_contained=ok_namespaces`), and needs 1 to 2 GB of memory. The maker's image alone had no `proof-key` in `/hosting/discovery` and its start command `/bin/bash` failed (the image has no shell). With the key written by `docker/editor`, the app's signature check passes on a local run. When trying the image on a machine whose network has no IPv6, add `--o:net.proto=IPv4` to `extra_params`.
