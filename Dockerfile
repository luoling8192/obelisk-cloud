# Node runs the server's TypeScript directly; only runtime dependencies are installed.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY drizzle ./drizzle
COPY scripts/migrate-from-sqlite.ts ./scripts/
ENV NODE_ENV=production OBC_DATA_DIR=/data
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/main.ts"]
