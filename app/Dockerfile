FROM node:22-slim

WORKDIR /srv/app

# Install production dependencies first for Docker layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy parser modules + hardened web prototype
COPY cli.js metrics.js ./
COPY app ./app

ENV NODE_ENV=production
ENV PORT=8080
ENV MAX_CONCURRENT_PARSES=1
ENV PARSE_TIMEOUT_MS=25000

# Run as non-root user
USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "app/server.js"]
