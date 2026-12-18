FROM node:24.22.0-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY *.mjs ./
COPY console/ console/

RUN install -d -m 0700 -o node -g node /data
ENV DOT_CONTAINER=1 DATA_DIR=/data PORT=4391 LOG_LEVEL=warn
USER node
EXPOSE 4391
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:4391/healthz').then(async r=>{if(!r.ok||!(await r.json()).ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["sh","-c","umask 077 && node configure-owner.mjs && exec node server.mjs"]
