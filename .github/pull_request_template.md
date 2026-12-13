## Summary

<!-- Briefly explain what changed and why. -->

## Changes

- 

## Verification

- [ ] `go vet ./internal/... ./cmd/... ./pkg/...` passes
- [ ] `go test -count=1 ./internal/... ./cmd/... ./pkg/...` passes
- [ ] Cross-platform `GOOS=darwin` / `GOOS=linux` / `GOOS=android` `go build` passes
- [ ] `pnpm --dir frontend run typecheck && pnpm --dir frontend run build` passes
- [ ] No real credentials, keys, or local `data/` files are committed
