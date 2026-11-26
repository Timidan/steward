#!/bin/sh
# deploy.sh [sprite]: copy Steward onto a Sprite, then run its setup there.
set -eu
S=${1:-steward}
SPRITE=${SPRITE:-sprite}
cd "$(dirname "$0")"
$SPRITE file push -p -s "$S" run.js server.js setup.js /home/sprite/steward/
URL=$($SPRITE info -s "$S" | sed -n 's/^URL: //p')
$SPRITE exec --no-stdin -s "$S" -- node /home/sprite/steward/setup.js "$URL"
