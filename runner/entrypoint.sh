#!/bin/sh
# Trust the per-container CA Cloudflare writes for HTTPS interception (the Durable Object registers its intercepts
# before starting the container, so the file exists by now), then idle: the Durable Object drives everything
# through `exec`.
set -e
ca=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -f "$ca" ]; then
  cp "$ca" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
  update-ca-certificates > /dev/null 2>&1
fi
exec sleep infinity
