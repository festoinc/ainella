FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3100

COPY package.json ./
COPY src ./src

RUN chown -R node:node /app
USER node
EXPOSE 3100

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD node -e "fetch('http://127.0.0.1:3100/health').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"

CMD ["node", "src/server.js"]
