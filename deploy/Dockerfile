FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.mjs ./
COPY src ./src
COPY shared ./shared
COPY public ./public
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/opt/playwright XIAOYI_EXECUTION_MODE=cloud XIAOYI_DATA=/data XIAOYI_PORT=43721 XIAOYI_HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npx playwright install --with-deps chromium && mkdir -p /data/workspace && chown -R node:node /data && chmod -R a+rX /opt/playwright
COPY --from=build /app/dist ./dist
COPY LICENSE NOTICE ./
COPY server ./server
COPY shared ./shared
COPY assets/ocr ./assets/ocr
COPY scripts/cloud-health.mjs ./scripts/cloud-health.mjs
USER node
EXPOSE 43721
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s CMD ["node", "scripts/cloud-health.mjs"]
CMD ["node", "server/index.mjs"]
