# Web application image (used locally by docker compose and, later, by AWS ECS Fargate).
FROM node:26.15.1-bookworm-slim

ENV NEXT_TELEMETRY_DISABLED=1
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Run as the unprivileged "node" user; attachments are written to /data/files, and the key that
# encrypts companies' API keys to /data/secrets.
RUN mkdir -p /data/files /data/secrets && chmod 700 /data/secrets && chown -R node:node /data /app/.next
USER node

CMD ["npm", "start"]
