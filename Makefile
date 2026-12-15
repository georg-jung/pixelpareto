# PixelPareto developer commands. `make help` lists them.
# Everything here also works without make: see the commands in each target.

.PHONY: help setup wasm licenses dev build test test-rust test-web e2e lint fmt deny coverage bench corpus fixtures ci clean

help: ## Show this help
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-10s %s\n", $$1, $$2}'

setup: ## Install toolchains and dependencies (Rust via rust-toolchain.toml, npm, Playwright Chromium)
	rustup show active-toolchain || rustup toolchain install
	cd web && npm ci && npx playwright install chromium

wasm: ## Build the WebAssembly modules (plain and relaxed SIMD) into web/src/wasm/
	scripts/build-wasm.sh

licenses: ## Generate third-party license notices (needs cargo-about)
	scripts/third-party-licenses.sh

dev: wasm ## Run the web app with hot reload
	cd web && npm run dev

build: wasm licenses ## Production build of the web app into web/dist/
	cd web && npm run build

test: test-rust test-web ## Run all fast tests

test-rust: ## Rust unit + integration tests (uses exiftool/tiffcp/djpeg when installed)
	cargo test --workspace

test-web: ## Frontend unit tests
	cd web && npm test

e2e: wasm ## Browser tests (Playwright, real WASM encoder)
	cd web && npm run test:e2e

lint: ## Formatting check, clippy, frontend lint and typecheck
	cargo fmt --all --check
	cargo clippy --workspace --all-targets -- -D warnings
	cd web && npm run lint && npm run typecheck

fmt: ## Format Rust and frontend code
	cargo fmt --all
	cd web && npm run format

deny: ## License, advisory and source checks (needs cargo-deny)
	cargo deny check

coverage: ## Core library line coverage (needs cargo-llvm-cov)
	cargo llvm-cov --package pixelpareto-core --summary-only

bench: ## Native speed + quality/size benchmarks on synthetic images
	cargo run --release -p pixelpareto-cli -- bench

corpus: ## Download public test photos into corpus/ (then: bench --suite pareto --images corpus)
	scripts/download-corpus.sh

fixtures: ## Generate large synthetic TIFFs (24 MP, 16-bit) into fixtures-generated/
	mkdir -p fixtures-generated
	cargo run --release -p pixelpareto-cli -- gen-fixture fixtures-generated/24mp-zip.tif
	cargo run --release -p pixelpareto-cli -- gen-fixture --compression none --seed 2 fixtures-generated/24mp-raw.tif
	cargo run --release -p pixelpareto-cli -- gen-fixture --profile adobe --orientation 6 --seed 3 fixtures-generated/24mp-adobe-rot.tif

ci: lint test e2e deny ## Roughly what CI runs

clean: ## Remove build outputs
	cargo clean
	rm -rf web/dist web/src/wasm/*.wasm fixtures-generated bench-results
