# syntax=docker/dockerfile:1
# Cloudflare Containers run linux/amd64 images. Keep the platform explicit so
# local builds on Apple Silicon / arm64 machines produce a compatible image.
FROM --platform=linux/amd64 golang:1.25.4-bookworm AS builder

WORKDIR /app

# Cache dependencies separately from the source tree.
COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o /app/mcp-gitee .

FROM --platform=linux/amd64 debian:bookworm-slim

# ca-certificates is required for HTTPS calls to the Gitee API.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -r -u 1000 -m gitee

WORKDIR /app

COPY --from=builder --chown=1000:1000 /app/mcp-gitee /app/mcp-gitee

USER gitee

EXPOSE 8080

# Streamable HTTP transport on 0.0.0.0:8080; the Worker talks to this port
# through the Durable Object Container API.
ENTRYPOINT ["/app/mcp-gitee"]
CMD ["--transport=http", "--address=0.0.0.0:8080"]
