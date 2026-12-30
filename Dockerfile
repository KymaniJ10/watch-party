FROM node:22-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Intel/AMD hardware encoding (VIDEO_ENCODER=h264_vaapi): uncomment, then rebuild.
# RUN apt-get update \
#  && apt-get install -y --no-install-recommends intel-media-va-driver mesa-va-drivers \
#  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE NOTICE server.js ./
COPY lib ./lib
COPY public ./public

# New named volumes copy this ownership, so the non-root user can write to them.
RUN mkdir -p /data /hls && chown node:node /data /hls && chmod 700 /data

ENV NODE_ENV=production DATA_DIR=/data HLS_DIR=/hls PORT=8787
USER node
EXPOSE 8787
VOLUME ["/data", "/hls"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["tini", "--"]
CMD ["node", "server.js"]
