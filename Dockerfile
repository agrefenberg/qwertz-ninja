FROM node:22-alpine
WORKDIR /app
# QN_CHILD_UID: Der Update-Dienst läuft als root, die App selbst als Benutzer node (1000).
ENV NODE_ENV=production PORT=3000 DB_FILE=/data/qwertz-ninja.sqlite QN_UPDATES_DIR=/updates QN_CHILD_UID=1000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
RUN mkdir -p /data /updates && chown node:node /data /updates
VOLUME /data
VOLUME /updates
EXPOSE 3000
# Zeigt in „docker ps“, ob die App antwortet (healthy/unhealthy).
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/setup >/dev/null || exit 1
# Der Update-Dienst startet die App und tauscht sie bei einem Update aus dem Admin-Bereich aus.
CMD ["node", "--no-warnings=ExperimentalWarning", "server/supervisor.js"]
