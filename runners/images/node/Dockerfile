# Sandbox base image: Node 24, pnpm, git, gh, Playwright browsers, the three harness CLIs and the
# browser MCP server for computer use (with the Chromium build it expects), and the SigNoz MCP server.
# Pin CLI versions here so adapter contract tests and real runs agree.
FROM mcr.microsoft.com/playwright:v1.56.0-noble AS runner
ARG CLAUDE_CODE_VERSION=2.1.290
ARG CODEX_VERSION=0.163.0
ARG OPENCODE_VERSION=0.15.0
ARG PLAYWRIGHT_MCP_VERSION=0.0.83
# Aikido's MCP server for the built-in `aikido` server (stdio, configured by AIKIDO_API_KEY).
ARG AIKIDO_MCP_VERSION=1.0.37
# SigNoz MCP server for the SigNoz template's self-hosted option (stdio, configured by SIGNOZ_URL and SIGNOZ_API_KEY).
ARG SIGNOZ_MCP_VERSION=0.15.0
ARG SIGNOZ_MCP_SHA256_AMD64=9b0ac2e11a84f71b35590bf128ebad607286649a7e23e0bd6bcb9c6f9a3457ce
ARG SIGNOZ_MCP_SHA256_ARM64=fd31faf102993f471e02c43e52bc69a956490c5beadfc5bb0b87710edbb1e5e4
# Grafana's MCP server for the built-in `grafana` server (stdio, configured by GRAFANA_URL and GRAFANA_SERVICE_ACCOUNT_TOKEN).
ARG GRAFANA_MCP_VERSION=2.7.0
ARG GRAFANA_MCP_SHA256_AMD64=7effe16905cfae78590bea387109fe26cfc0a1d03e79ad2dd260f8b1f0ab9025
ARG GRAFANA_MCP_SHA256_ARM64=2a5032d79419fd6fd5d84a3ebd3c83400ebc6da6dd5d0ba95ca060b0f22b67b4
# Node 24 LTS: repositories that require Node >=24 install and test as they do in their own CI, and
# Node 22 projects run on it too. The base image's Node 22.20 is older than corepack 0.36 supports
# (^22.22.2 || ^24.15.0) and its fetch cannot use HTTPS_PROXY (NODE_USE_ENV_PROXY), so corepack could
# not download pnpm through the egress proxy.
ARG NODE_VERSION=24.23.0
ARG NODE_SHA256_AMD64=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a
ARG NODE_SHA256_ARM64=bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd
# The bundled corepack cannot run pnpm 11+ (native binaries, no bin/pnpm.cjs).
ARG COREPACK_VERSION=0.36.0
# Node, checksum-verified, in /usr/local (ahead of the base image's /usr/bin/node on PATH).
RUN arch="$(dpkg --print-architecture)" && narch="$([ "$arch" = arm64 ] && echo arm64 || echo x64)" \
  && sum="$([ "$arch" = arm64 ] && echo "$NODE_SHA256_ARM64" || echo "$NODE_SHA256_AMD64")" \
  && curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${narch}.tar.gz" \
  && echo "$sum  /tmp/node.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --exclude CHANGELOG.md --exclude LICENSE --exclude README.md \
  && rm /tmp/node.tar.gz && hash -r && node -v
RUN arch="$(dpkg --print-architecture)" \
  && sum="$([ "$arch" = arm64 ] && echo "$SIGNOZ_MCP_SHA256_ARM64" || echo "$SIGNOZ_MCP_SHA256_AMD64")" \
  && curl -fsSL -o /tmp/signoz-mcp.tgz "https://github.com/SigNoz/signoz-mcp-server/releases/download/v${SIGNOZ_MCP_VERSION}/signoz-mcp-server_linux_${arch}.tar.gz" \
  && echo "$sum  /tmp/signoz-mcp.tgz" | sha256sum -c - \
  && tar -xzf /tmp/signoz-mcp.tgz -C /tmp && install -m 0755 "/tmp/signoz-mcp-server_linux_${arch}/bin/signoz-mcp-server" /usr/local/bin/ \
  && rm -rf /tmp/signoz-mcp*
RUN arch="$(dpkg --print-architecture)" && garch="$([ "$arch" = arm64 ] && echo arm64 || echo x86_64)" \
  && sum="$([ "$arch" = arm64 ] && echo "$GRAFANA_MCP_SHA256_ARM64" || echo "$GRAFANA_MCP_SHA256_AMD64")" \
  && curl -fsSL -o /tmp/grafana-mcp.tgz "https://github.com/grafana/mcp-grafana/releases/download/v${GRAFANA_MCP_VERSION}/mcp-grafana_Linux_${garch}.tar.gz" \
  && echo "$sum  /tmp/grafana-mcp.tgz" | sha256sum -c - \
  && mkdir /tmp/grafana-mcp && tar -xzf /tmp/grafana-mcp.tgz -C /tmp/grafana-mcp && install -m 0755 /tmp/grafana-mcp/mcp-grafana /usr/local/bin/ \
  && rm -rf /tmp/grafana-mcp* && mcp-grafana --version
RUN npm install -g corepack@${COREPACK_VERSION} && corepack enable \
  && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION} opencode-ai@${OPENCODE_VERSION} @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} @aikidosec/mcp@${AIKIDO_MCP_VERSION} \
  && cd "$(npm root -g)/@playwright/mcp" && npx --no-install playwright install chromium \
  && useradd -m -u 1000 agent || true
# GitHub CLI from GitHub's signed apt repository: agents read issues and pull requests and attach media (ADR-021).
RUN install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL -o /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/* && gh --version
# Repositories pin their package manager (packageManager); fetch it without asking.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
USER 1000
WORKDIR /workspace

# Studio's sandbox image (target "studio"): the runner plus Studio's Next.js template at
# /opt/kiln/templates/nextjs with node_modules installed and a warm pnpm store, so a new Studio App is
# a copy and a chat worktree's `pnpm install --prefer-offline` needs no network. The template comes in
# as the named context "template" (templates/nextjs), so this stage needs no runner image from a registry:
#   docker build --target studio --build-context template=templates/nextjs -t kiln-runner-studio:local runners/images/node
FROM runner AS studio
# The store and corepack's pnpm live outside $HOME, so a sandbox that runs with another HOME
# (Kubernetes, a different user) still finds them.
ENV npm_config_store_dir=/opt/kiln/pnpm-store \
  COREPACK_HOME=/opt/kiln/corepack \
  NEXT_TELEMETRY_DISABLED=1
USER root
RUN mkdir -p /opt/kiln/templates/nextjs /opt/kiln/pnpm-store /opt/kiln/corepack && chown -R 1000:1000 /opt/kiln
USER 1000
WORKDIR /opt/kiln/templates/nextjs
COPY --from=template --chown=1000:1000 . .
# Install from the lockfile, then type-check so a broken template fails the build, not an App.
RUN pnpm install --frozen-lockfile && pnpm typecheck && rm -f tsconfig.tsbuildinfo
WORKDIR /workspace

# Stack sandbox (target "stack", ADR-020): the runner plus Postgres and Redis, so a product's whole
# stack runs in one sandbox as processes (no Docker socket, ADR-017). `postgres-start` makes a
# throwaway cluster with trust auth and runs it in the foreground on $PORT (default 5432):
#   docker build --target stack -t kiln-runner-stack:local runners/images/node
FROM runner AS stack
USER root
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql postgresql-contrib redis-server \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s /usr/lib/postgresql/*/bin/initdb /usr/local/bin/initdb \
  && ln -s /usr/lib/postgresql/*/bin/postgres /usr/local/bin/postgres \
  && printf '%s\n' '#!/bin/sh' 'set -e' 'data="${PGDATA:-$HOME/.kiln/pg}"' \
     'if [ ! -s "$data/PG_VERSION" ]; then mkdir -p "$data" && initdb -A trust -U "${PGUSER:-kiln}" -D "$data" >/dev/null; fi' \
     'exec postgres -D "$data" -p "${PORT:-5432}" -k /tmp -c listen_addresses=localhost -c fsync=off -c full_page_writes=off' \
     > /usr/local/bin/postgres-start && chmod 0755 /usr/local/bin/postgres-start
USER 1000
WORKDIR /workspace

# The default target stays the runner image.
FROM runner
