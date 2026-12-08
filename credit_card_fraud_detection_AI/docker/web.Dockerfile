FROM node:24-alpine AS build
WORKDIR /app
ARG VITE_HOME_COUNTRY=IN
ARG VITE_BASE_CURRENCY=INR
ENV VITE_HOME_COUNTRY=$VITE_HOME_COUNTRY
ENV VITE_BASE_CURRENCY=$VITE_BASE_CURRENCY
COPY package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/fraud-core/package.json packages/fraud-core/package.json
RUN npm install --ignore-scripts
COPY apps/web apps/web
COPY packages/fraud-core packages/fraud-core
RUN npm run build --workspace @fraud/web

FROM nginx:stable-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80

