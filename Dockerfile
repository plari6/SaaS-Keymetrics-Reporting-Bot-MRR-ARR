# Node 24 runs the TypeScript sources directly (type stripping): no build step.
FROM node:24-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=8787
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
ENTRYPOINT ["node", "bin/saasmetrics.ts"]
CMD ["serve"]
