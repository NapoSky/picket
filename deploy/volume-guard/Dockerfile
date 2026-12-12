FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY main.go ./main.go
RUN --network=none CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /volume-guard main.go

FROM scratch
COPY --from=build /volume-guard /volume-guard
ENTRYPOINT ["/volume-guard"]
