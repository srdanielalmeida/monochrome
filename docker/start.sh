#!/bin/sh
set -e

bun run /app/server/index.js &
exec nginx -g "daemon off;"
