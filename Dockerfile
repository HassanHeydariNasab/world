FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/package.json
RUN npm ci --omit=dev --workspaces=false && npm cache clean --force
RUN apk add --no-cache curl
COPY src ./src
COPY migrations ./migrations
COPY scripts/setup-avatars.ts ./scripts/setup-avatars.ts
USER node
EXPOSE 3000
CMD ["node", "src/main.ts"]
