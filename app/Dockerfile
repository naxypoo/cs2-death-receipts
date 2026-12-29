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
ENV MAX_IN_FLIGHT_JOBS=1
ENV UPLOAD_TIMEOUT_MS=240000
ENV PARSE_TIMEOUT_MS=120000

# Run as non-root user
USER node

EXPOSE 8080

# Supports both HTTP/1.1 (default) and cleartext HTTP/2 h2c (USE_HTTP2=1 for Cloud Run --use-http2)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.PORT||8080;if(process.env.USE_HTTP2==='1'){const h2=require('node:http2');const c=h2.connect('http://127.0.0.1:'+p);c.on('error',()=>process.exit(1));const r=c.request({':path':'/healthz'});r.on('response',h=>{c.close();process.exit(h[':status']===200?0:1);});r.on('error',()=>{c.close();process.exit(1);});r.end();}else{fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1));}"

CMD ["node", "app/server.js"]
