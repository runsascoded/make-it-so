# The session sandbox: node, pnpm, git, ImageMagick (for members' photos), Python with click and Pillow (for sites'
# image scripts) and Claude Code, run as an unprivileged `agent` user. make-it-so's session Durable Object
# (`src/worker/runner.ts`) drives it with `exec`. It holds no credentials: its only network access is the
# controller's outbound proxy (`src/worker/outbound.ts`).
FROM node:24-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates git imagemagick python3 python3-click python3-pil ripgrep util-linux \
 && rm -rf /var/lib/apt/lists/*

# Claude Code's flags and event format change between releases: bump this pin deliberately, with `src/runner/events.ts`.
RUN npm install --global pnpm@10 @anthropic-ai/claude-code@2.1.337 \
 && npm cache clean --force

RUN useradd --create-home --shell /bin/bash agent \
 && mkdir -p /home/agent/.mis \
 && chown -R agent:agent /home/agent

# Sites' own `.gitignore`s often leave generated output to developers' global excludes.
COPY gitignore /etc/mis/gitignore
RUN git config --system core.excludesFile /etc/mis/gitignore

COPY entrypoint.sh /usr/local/bin/mis-entrypoint
COPY mis-turn.sh /usr/local/bin/mis-turn
COPY mis-check.sh /usr/local/bin/mis-check
COPY mis-stop.sh /usr/local/bin/mis-stop
COPY uv.sh /usr/local/bin/uv
RUN chmod 755 /usr/local/bin/mis-entrypoint /usr/local/bin/mis-turn /usr/local/bin/mis-check /usr/local/bin/mis-stop /usr/local/bin/uv

WORKDIR /home/agent
ENTRYPOINT ["/usr/local/bin/mis-entrypoint"]
