#!/bin/sh
# Trust the per-container CA Cloudflare writes for HTTPS interception (the Durable Object registers its intercepts
# before starting the container, so the file exists by now), mark the sandbox ready once the bundle includes it, then
# idle: the Durable Object drives everything through `exec`, after it sees /run/mis-ready.
set -e
ca=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -f "$ca" ]; then
  cp "$ca" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
  update-ca-certificates > /dev/null 2>&1
fi
touch /run/mis-ready
exec sleep infinity
