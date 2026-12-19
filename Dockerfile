# Multi-arch build (amd64, arm64 for a Raspberry Pi): docker buildx build --platform linux/arm64 -t cash-flow .

# ---- web: compile the Angular app ----
FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /web
ENV NG_CLI_ANALYTICS=false
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npx ng build --configuration production

# ---- server: Go binary with the web app embedded ----
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS server
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY --from=web /web/dist/web/browser/ ./web/dist/
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /cashflow .

# ---- runtime ----
# Plain alpine (busybox wget for the health check). CA certificates come from the Go image; zone data is in the binary.
FROM alpine:3.22
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=server /cashflow /usr/local/bin/cashflow
USER 10001:10001
ENV LISTEN_ADDR=0.0.0.0:8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
ENTRYPOINT ["cashflow"]
