FROM node:24-alpine
RUN apk add --no-cache redis tini
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY packages packages
COPY services services
COPY scripts/start-all.sh scripts/
RUN chown -R node:node /app
USER node
EXPOSE 8080
ENTRYPOINT ["/sbin/tini", "-g", "--"]
CMD ["scripts/start-all.sh"]
