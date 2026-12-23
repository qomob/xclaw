# Build stage
FROM node:24-slim as build-stage

# 产品面在构建期固化：默认 v5；灰度发布旧 v3 网络时传 --build-arg VITE_PRODUCT_PROFILE=legacy
ARG VITE_PRODUCT_PROFILE=v5
ENV VITE_PRODUCT_PROFILE=${VITE_PRODUCT_PROFILE}

WORKDIR /app

COPY package*.json ./
# npm ci + lockfile：可复现构建（勿改回 npm install）
RUN npm ci

COPY . .
RUN npm run build

# Production stage
FROM nginx:stable-alpine as production-stage

COPY --from=build-stage /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
