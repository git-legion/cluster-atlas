# syntax=docker/dockerfile:1
ARG KUBECTL_VERSION=v1.36.1
FROM registry.k8s.io/kubectl:${KUBECTL_VERSION} AS kubectl
FROM node:24-alpine AS ui
WORKDIR /src/web
COPY web/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY internal/ ./internal/
COPY main.go ./
COPY --from=ui /src/web/dist ./web/dist
ENV CGO_ENABLED=0
RUN --mount=type=bind,from=kubectl,source=/bin/kubectl,target=/usr/local/bin/kubectl \
    --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod \
    go test ./... && go build -trimpath -ldflags="-s -w" -o /out/cluster-atlas .

FROM alpine:3.22 AS runtime
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY --from=build /out/cluster-atlas /usr/local/bin/cluster-atlas
ENV HOME=/tmp ATLAS_LISTEN=0.0.0.0:8080 KUBECONFIG=/kube/config
USER 10001:10001
RUN kubectl version --client
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=3s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/cluster-atlas"]
