#!/bin/sh
# PID 1 of the image: nginx in front, backend, frontend and orchestrator under
# pm2 behind it.
#
# It used to be `sh -c "nginx && pnpm run pm2"`. That shell never passed
# SIGTERM on, so `docker stop` waited out the whole grace period and then
# SIGKILLed everything: no app ran its shutdown, a publish in progress was cut
# halfway. This script starts the same things in the same order, then waits.
#
# On SIGTERM (docker stop) or SIGINT it stops front to back, at most ~40 s in
# all, so give the container a stop grace period of 60 s:
#   1. nginx stops taking connections and finishes the requests it already
#      has (up to 10 s). They still need the backend and the frontend, which
#      are still running: an upload nginx is still receiving goes through.
#   2. pm2 stops the apps. It signals each one and gives it its kill_timeout
#      (30 s, set in each app's `pm2` script) to finish: the orchestrator lets
#      the activities it is running finish.
#   3. Exit 0.

# pm2 signals every process of an app: the pnpm wrapper it runs, the shell,
# dotenv and node. On its default SIGINT the pnpm wrapper outlives node and
# pm2 waits out the whole kill_timeout before it SIGKILLs it; on SIGTERM the
# wrapper exits with the rest. The apps handle both.
export PM2_KILL_SIGNAL=SIGTERM

stopping=""
logs=""

stop() {
  # A second signal while stopping changes nothing.
  [ -n "$stopping" ] && return
  stopping=1
  trap '' TERM INT
  echo "[entrypoint] $1 received, stopping nginx, then the apps"
  if [ -f /run/nginx.pid ]; then
    nginx -s quit
    waited=0
    while [ -f /run/nginx.pid ] && [ "$waited" -lt 50 ]; do
      sleep 0.2
      waited=$((waited + 1))
    done
    # A stream still open after 10 s (an SSE client: MCP, the Copilot) is
    # cut, so open streams do not lengthen every deploy.
    [ -f /run/nginx.pid ] && nginx -s stop
  fi
  pm2 kill
  [ -n "$logs" ] && kill "$logs" 2>/dev/null
  echo "[entrypoint] stopped"
  exit 0
}

trap 'stop SIGTERM' TERM
trap 'stop SIGINT' INT

nginx || exit $?

# What `pnpm run pm2` runs (the root pm2-run script), with `pm2 logs` moved to
# the background so this shell is free to answer a signal.
pm2 delete all || true
pnpm run prisma-apply || exit $?
pnpm run --parallel pm2 || exit $?

pm2 logs &
logs=$!
wait "$logs"
# `pm2 logs` ended without a signal: exit, as `pnpm run pm2` did, and let the
# restart policy start the container again.
exit $?
