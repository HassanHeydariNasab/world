FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/package.json
RUN npm ci --workspace frontend --include-workspace-root=false
COPY frontend ./frontend
ARG VITE_WORLD_SERVER_URL=http://127.0.0.1:3000
RUN npm run build:web

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5173
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/package.json
RUN npm ci --omit=dev --workspace frontend --include-workspace-root=false && npm cache clean --force
COPY --from=build /app/frontend/build ./frontend/build
USER node
EXPOSE 5173
CMD ["node", "frontend/build/index.js"]
