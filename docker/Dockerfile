# Playwright image with the matching Chromium; the version must match "playwright" in package.json
# (Renovate updates both together, CI checks it). The build context is the repository root:
#   docker build -f docker/Dockerfile -t md2jpg .
FROM mcr.microsoft.com/playwright:v1.64.1-noble

# security updates of the Ubuntu base image; the nightly scan rebuilds without cache when the
# published image has fixable vulnerabilities – only this step then pulls in the fixes
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY md2jpg.mjs ./

WORKDIR /data
ENTRYPOINT ["node", "/app/md2jpg.mjs", "--browser", "chromium"]
