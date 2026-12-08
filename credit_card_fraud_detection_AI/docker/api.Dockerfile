FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/fraud-core/package.json packages/fraud-core/package.json
RUN npm install --omit=dev --ignore-scripts
COPY apps/api apps/api
COPY packages/fraud-core packages/fraud-core
USER node
EXPOSE 3001
CMD ["node", "apps/api/src/index.js"]

