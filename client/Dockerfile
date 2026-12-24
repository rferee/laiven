FROM node:26-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Runs as a non-root user. Binding port 80 works because Docker sets
# net.ipv4.ip_unprivileged_port_start=0 in containers, so the port deployments
# publish does not change.
FROM nginx/nginx-unprivileged:1.30-alpine
# Pick up Alpine fixes the upstream image doesn't carry yet (busybox, ssl_client).
USER root
RUN apk upgrade --no-cache
USER 101
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/templates/default.conf.template
# host:port of the API server, substituted into nginx.conf at container start.
ENV API_UPSTREAM=laiven-server:3001
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/ && wget -q --spider http://127.0.0.1/api/health/live
CMD ["nginx", "-g", "daemon off;"]
