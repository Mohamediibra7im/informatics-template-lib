#!/usr/bin/env bash
# Updates the site on the server to the newest `main`, or to the branch given
# as the first argument. If the new version is not healthy, the old one returns.
#
# It runs as root, so the server must use its own installed copy: changing this
# file does nothing there until someone installs it again.
# CI logs are public: never print container logs or .env from here.
set -euo pipefail

branch=${1:-main}
app=informatics-template-lib
owner=mohamed

exec 9>"/run/deploy-$app.lock"
flock 9

cd "/home/$owner/$app"
sudo -H -u "$owner" git pull --ff-only origin "$branch"

# The last check reads the database through the site, which answers with an
# empty list, not an error, when the database is out of reach.
start() {
  docker compose up -d --no-build --wait --wait-timeout 90 &&
    curl -fsS --max-time 20 --retry 3 http://127.0.0.1:3020/api/categories | grep -q '"id"'
}

# Remember what runs now, not what was built last.
for s in web pdf; do
  id=$(docker compose ps -q "$s")
  [ -z "$id" ] || docker tag "$(docker inspect -f '{{.Image}}' "$id")" "$app-$s:previous"
done

# A failed build or migration stops here, with the old containers still running.
# Going back restores the site only: a migration must also suit the old version.
nice docker compose --profile tools build --quiet
docker compose run --rm migrate
docker image rm "$app-migrate" >/dev/null # large, and only needed for that

if ! start; then
  echo "The new version is not healthy. Going back to the previous one."
  for s in web pdf; do docker tag "$app-$s:previous" "$app-$s:latest"; done
  start || echo "The previous version is not healthy either: look at the server now."
  exit 1
fi

# Only our own leftovers: other sites share this server.
docker image prune -f --filter "label=app=$app"
echo "Deployed $(sudo -H -u "$owner" git rev-parse --short HEAD)"
