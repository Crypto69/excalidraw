#!/bin/sh
# Pull the checked out branch, rebuild and restart Excalidraw, and show what's
# running. Works like the deploy.sh of the other projects on the NAS.
#
# Usage, on the NAS:  ./deploy.sh             (pulls first)
#                     ./deploy.sh --no-pull   (builds what is checked out)
#
# First time (there's no git on the NAS, so borrow it from a container):
#   cd /Volume5/excalidraw
#   docker run --rm -v "$PWD:/w" -w /w -e HOME=/tmp alpine/git clone \
#     --branch feat/saved-diagrams --single-branch \
#     https://github.com/Crypto69/excalidraw.git app
#   sh app/deploy.sh --no-pull
#
# Diagrams are in ./diagrams-data. Each deploy backs them up first, to
# ./diagrams-data/backups (the last 10 are kept).
# To use another port than 3765, put EXCALIDRAW_PORT=<port> in .env.
set -e
cd "$(dirname "$0")"

# plain `ssh nas cmd` and cron don't read ~/.bashrc, which adds docker
if ! command -v docker >/dev/null 2>&1; then
  for d in /Volume*/@apps/DockerEngine/dockerd/bin; do
    [ -x "$d/docker" ] && PATH="$PATH:$d" && export PATH && break
  done
fi
command -v docker >/dev/null 2>&1 || { echo "docker not found" >&2; exit 1; }

# modes: the TOS share changes them by itself, which isn't a local edit
if command -v git >/dev/null 2>&1; then
  run_git() { git -c core.fileMode=false "$@"; }
else
  run_git() {
    docker run --rm -v "$PWD:/repo" -w /repo -e HOME=/tmp alpine/git \
      -c safe.directory=/repo -c core.fileMode=false "$@" </dev/null
  }
fi

if [ "$1" != "--no-pull" ]; then
  echo "pulling latest..."
  run_git pull --ff-only
fi
# TOS share ACLs strip modes on checkout, and the build copies them
find . -path ./diagrams-data -prune -o -path ./.git -prune -o \
  -exec chmod a+rX {} + 2>/dev/null || true
chmod +x deploy.sh 2>/dev/null || true

GIT_SHA="$(run_git rev-parse --short HEAD 2>/dev/null || echo unknown)"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%MZ)"
export GIT_SHA BUILD_TIME

echo "building excalidraw $GIT_SHA ($BUILD_TIME)"
docker compose build --pull

# after the build, so that it includes everything drawn in the meantime
mkdir -p diagrams-data/backups
if [ -f diagrams-data/diagrams.db ]; then
  if [ -z "$(docker compose ps -q --status running excalidraw)" ]; then
    echo "not running, so the diagrams are copied as they are"
    cp diagrams-data/diagrams.db \
      "diagrams-data/backups/diagrams-$(date +%Y%m%d-%H%M%S).db"
  else
    # a consistent copy, even while something is being saved
    docker compose exec -T excalidraw \
      node --disable-warning=ExperimentalWarning -e '
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync("/data/diagrams.db");
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare("VACUUM INTO ?").run(
          `/data/backups/diagrams-${process.argv[1]}.db`,
        );
      ' "$(date +%Y%m%d-%H%M%S)" </dev/null
  fi
  echo "backed up the diagrams"
  # shellcheck disable=SC2012
  ls -1t diagrams-data/backups/diagrams-*.db | tail -n +11 |
    while read -r old; do rm -f "$old"; done
fi

docker compose up -d

port="$(sed -n 's/^EXCALIDRAW_PORT=//p' .env 2>/dev/null | tail -1)"
port="${port:-3765}"
echo "waiting for it to come up..."
i=0
while [ $i -lt 30 ]; do
  out="$(curl -s --max-time 3 "http://localhost:$port/api/version" || true)"
  case "$out" in
    *"\"$GIT_SHA\""*)
      echo "running on port $port: $out"
      docker compose ps
      exit 0 ;;
  esac
  i=$((i + 1))
  sleep 1
done
echo "NOT up after 30s. See: docker compose logs excalidraw" >&2
docker compose ps
exit 1
