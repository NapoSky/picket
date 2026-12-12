ARG POSTGRES_IMAGE=postgres:19-alpine
FROM golang:1.27.5-alpine AS guard
WORKDIR /src
COPY main.go ./main.go
RUN --network=none CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /volume-guard main.go

FROM ${POSTGRES_IMAGE}
RUN apk add --no-cache cryptsetup e2fsprogs util-linux rsync python3 su-exec
COPY --from=guard /volume-guard /usr/local/bin/picket-volume-guard
