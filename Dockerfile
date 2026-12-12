FROM node:24-bookworm
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright DATA_DIR=/data WORKSPACE=/workspace HOST=0.0.0.0
WORKDIR /app
COPY package*.json ./
RUN npm ci && npx playwright install --with-deps chromium && npm install -g pnpm@10 && mkdir /data /workspace && chown node:node /data /workspace
COPY src src
COPY ui ui
RUN npm run build
USER node
EXPOSE 3000
CMD ["npm","start"]
