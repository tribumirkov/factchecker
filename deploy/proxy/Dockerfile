FROM --platform=$BUILDPLATFORM golang:1.27-alpine@sha256:cf2fc05a29c7c40e7e14c6528ed5ca016d2b82daa1104c8004d9679589c7ed4d AS build
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY main.go ./
# Use the Caddy release with the upstream Go dependency security patches.
RUN go mod init factchecker-proxy \
    && go get github.com/caddyserver/caddy/v2@v2.11.9 \
       github.com/klauspost/compress@v1.20.2 golang.org/x/net@v0.64.0 \
       go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 \
       go.opentelemetry.io/otel/sdk@v1.47.0 go.opentelemetry.io/otel/sdk/log@v1.47.0 \
    && go mod tidy \
    && CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
       go build -mod=readonly -trimpath -o /out/caddy .

FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
ARG REVISION=local
LABEL org.opencontainers.image.source="https://github.com/tribumirkov/factchecker" \
      org.opencontainers.image.revision="${REVISION}"
RUN apk upgrade --no-cache
COPY --from=build /out/caddy /usr/bin/caddy
