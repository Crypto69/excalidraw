# Self-hosting with saved diagrams

This fork adds a small server that saves diagrams, so that you can have many of them, and open them from any browser that reaches the server. One container serves both the app and the diagrams. It runs on any x86_64 or ARM64 machine with Docker and Compose v2, such as a home NAS.

> **There are no accounts.** Whoever can reach the server can read, change and delete every diagram. Keep it on a network you trust (your LAN, a VPN), and don't expose it to the internet.

## Install

`<dir>` is the folder to keep it in, on a volume with space for your diagrams.

```bash
cd <dir>
git clone --branch feat/saved-diagrams --single-branch https://github.com/Crypto69/excalidraw.git app
sh app/deploy.sh --no-pull
```

If the machine has no git (some NAS systems don't), borrow it from a container. `deploy.sh` does the same for later updates.

```bash
docker run --rm -v "$PWD:/w" -w /w -e HOME=/tmp alpine/git clone --branch feat/saved-diagrams --single-branch https://github.com/Crypto69/excalidraw.git app
```

Then open `http://<host>:3765`.

To use another port, put `EXCALIDRAW_PORT=<port>` in `app/.env` before deploying.

### Replacing a stock Excalidraw

Stock Excalidraw keeps its one drawing in the browser, tied to the address of the app. Export it first, to be safe. If the new app has the same address and port, that drawing is saved as a diagram once you open the app. That's per browser, so open it in each one you've used.

The container is named `excalidraw`. If yours has that name and wasn't started by a Compose project named `excalidraw`, remove it before deploying.

## Update

```bash
cd <dir>/app
./deploy.sh              # pull, back up the diagrams, build, restart
./deploy.sh --no-pull    # the same with what's checked out
```

The script waits until the new build answers, and fails if it doesn't. To see what's running:

```bash
curl http://<host>:3765/api/version
# {"commit":"a3b1ab51","built":"2026-12-30T05:42Z"}
```

If a browser still shows the previous version after an update, reload the page once or twice: the app is cached for offline use.

To go back to an earlier version, check it out and deploy it with `--no-pull`.

## Data and backups

Everything is in `<dir>/app/diagrams-data`, which git ignores:

| Path | Contents |
| --- | --- |
| `diagrams.db` | all diagrams and their images (SQLite) |
| `backups/` | a copy from before each deploy, of which the last 10 are kept |

The copies are on the same disk, so include the folder in your regular backups as well.

To restore a copy (this replaces all current diagrams):

```bash
cd <dir>/app
docker compose stop
cp diagrams-data/diagrams.db diagrams-data/before-restore.db
cp diagrams-data/backups/diagrams-<date>.db diagrams-data/diagrams.db
docker compose start
```

## Good to know

- Drawings are saved by themselves, within a couple of seconds. The button at the top right shows the diagram's name and whether it's saved, and opens the list.
- Loading a file or a shared link makes a new diagram, and leaves the open one as it was.
- "Reset the canvas" clears the open diagram, and that gets saved, too. Use "New diagram" to start another one.
- While the server can't be reached, changes are kept in the browser, and saved once it's back.
- If a diagram was changed in two places at once, you're asked whether to keep both.
- Live collaboration and shareable links still go through Excalidraw's own servers, as in the stock app.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "Not saved, retrying" | The server doesn't answer. Check `docker compose ps` and `docker compose logs excalidraw`. |
| `port is already allocated` | Set another `EXCALIDRAW_PORT` in `.env`. |
| `container name "/excalidraw" is already in use` | Another Excalidraw is there: remove or rename its container. |
| `docker not found` | Add Docker to the `PATH`. Over SSH, some NAS systems only do that for interactive shells. |
| No diagrams after moving the folder | `diagrams-data` has to move along with the checkout. |

## Development

```bash
pnpm start:diagrams-server   # port 3010, stores in ./diagrams-data
pnpm start                   # the app, forwards /api/diagrams to it
pnpm test:diagrams-server    # tests of the server
pnpm test:app diagramSync    # tests of saving and switching
```

| Path | What |
| --- | --- |
| `diagrams-server/server.mjs` | the server (no dependencies besides Node) |
| `excalidraw-app/data/DiagramSync.ts` | saves the canvas, and switches between diagrams |
| `excalidraw-app/components/Diagrams.tsx` | the button and the dialog |

The image has to build without BuildKit, as some NAS systems lack buildx: no `RUN --mount`, `BUILDPLATFORM` or `TARGETARCH` in the `Dockerfile`.

To get the latest changes of Excalidraw itself into this branch:

```bash
git pull --no-rebase https://github.com/excalidraw/excalidraw.git master
```
