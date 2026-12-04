FROM node:24-alpine
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
ENV HOST=0.0.0.0 PORT=3080 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3080
CMD ["node", "server/index.mjs"]
