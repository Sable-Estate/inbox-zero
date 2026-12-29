#!/bin/sh
set -e

# This script runs at container startup.
# It replaces the build-time placeholders with runtime environment variables.

echo "🚀 Starting Inbox Zero..."

. /app/docker/scripts/configure-rds-ca.sh

/app/docker/scripts/replace-next-public-placeholders.sh

if [ "${SKIP_DB_MIGRATIONS:-false}" = "true" ]; then
    echo "Skipping database migrations during web startup."
else
    # New code must not run on a schema its migrations did not finish, so any
    # failure stops the start with the exit code of migrate.sh and the platform
    # restarts the copy.
    MIGRATE_STATUS=0
    /app/docker/scripts/migrate.sh || MIGRATE_STATUS=$?
    if [ "$MIGRATE_STATUS" -ne 0 ]; then
        echo "❌ Database migrations did not finish (exit code $MIGRATE_STATUS). Not starting the server."
        exit "$MIGRATE_STATUS"
    fi
fi

# Start the Next.js application
echo "✅ Configuration complete. Starting server..."
exec node apps/web/server.js
