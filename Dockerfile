# The server has no dependencies and Node runs its TypeScript directly, so there is no build step.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production OBC_DATA_DIR=/data
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/main.ts"]
