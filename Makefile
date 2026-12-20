# Copse — developer Makefile
#
# Two jobs, both idempotent and safe to re-run:
#
#   1. Docker CI runners — provision / (re)build / reprovision the self-hosted
#      GitHub Actions runner fleet (`make runners`). One unified image
#      (ci-runners/) serves both the e2e and check tiers; verifies the required
#      tooling is installed, that the `.env` is present and filled in, and scales
#      to however many runners you ask for. The image can prefetch lockfile-pinned
#      package inputs, but every job builds a fresh node_modules tree.
#
#   2. App dev loop — content-address dependencies and the `dist/` build, then
#      run the app (`make run`). Inputs and the output tree are verified by
#      bytes, so branch switches and preserved mtimes cannot hide stale state.
#
# Run `make` (or `make help`) for the full target list.

# Strict bash flags on Make versions that support `.SHELLFLAGS`. macOS ships
# GNU Make 3.81, which treats this as an ordinary variable and does not pass the
# flags to recipe shells, so recipes must still propagate pipeline failures
# explicitly. Multi-line shell blocks use backslash continuations because 3.81
# also predates .ONESHELL (3.82+).
SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

# ----------------------------------------------------------------------------
# Configuration (override on the command line, e.g. `make runners RUNNERS=5`)
# ----------------------------------------------------------------------------

# The unified runner fleet lives in ci-runners/ — one superset image that serves
# BOTH the e2e (Chromium/Xvfb) and check (typecheck/lint/unit) tiers via a single
# pool, so a box is eligible for whichever job is queued instead of one labelled
# fleet idling while the other saturates. Size for the heavy tier since e2e jobs
# land here too (~4-6 GB/runner), so 3 is a sane default.
RUNNER_DIR := ci-runners
RUNNERS ?= 3

# `docker compose` (v2 plugin) is preferred; fall back to legacy `docker-compose`.
DOCKER ?= docker
COMPOSE ?= $(shell \
  if $(DOCKER) compose version >/dev/null 2>&1; then echo "$(DOCKER) compose"; \
  elif command -v docker-compose >/dev/null 2>&1; then echo "docker-compose"; \
  else echo "$(DOCKER) compose"; fi)

# Run compose from inside the fleet directory so its `.env` resolves exactly as
# the README documents.
COMPOSE_IN_DIR := cd $(RUNNER_DIR) && $(COMPOSE)

# Minimum Node major.minor required by package.json `engines` (>=24).
NODE_MIN_MAJOR := 24
NODE_MIN_MINOR := 0

# nvm ships as a shell function loaded from nvm.sh, not a binary, so a recipe
# can't just call `nvm`. Source it (honouring $NVM_DIR, default ~/.nvm) and run
# `nvm use` to select the version pinned in .nvmrc before any node/npm command.
# nvm can replace its existing PATH entry in place, leaving an app-bundled Node
# first. Put the successfully selected Node first for Corepack and child scripts.
# Each recipe line is its own subshell, so this prefixes every node-touching
# recipe rather than running once. Sourced under `set +u` because nvm.sh trips
# the Makefile's `-u` flag; a no-op when nvm isn't installed, so PATH's node is
# used as a fallback (check-node then reports if that's too old).
NVM_DIR ?= $(HOME)/.nvm
USE_NVM := if [ -s "$(NVM_DIR)/nvm.sh" ]; then set +u; . "$(NVM_DIR)/nvm.sh"; if nvm use >/dev/null && [ -n "$${NVM_BIN:-}" ]; then export PATH="$$NVM_BIN:$$PATH"; fi; set -u; fi

# A prepared portable launcher supplies its own Node and package manager.
# Keep the same opt-in as Electron startup and tool-availability probes.
ifeq ($(COPSE_PRESERVE_PATH),1)
USE_NVM := :
endif

DEV_SYNC := node scripts/sync-dev.mts

# ----------------------------------------------------------------------------
# Help
# ----------------------------------------------------------------------------

.PHONY: help
help:
	@echo "Copse Makefile"
	@echo
	@echo "Docker CI runners (unified e2e+check fleet; RUNNERS=N):"
	@echo "  make runners             Provision, build & (re)start the fleet"
	@echo "  make runners-build       Build/refresh the runner image only (pulls latest base)"
	@echo "  make runners-reprovision Clean rebuild: down → build --no-cache → up (picks up new deps)"
	@echo "  make runners-restart     Restart the running containers"
	@echo "  make runners-down        Stop & remove the fleet"
	@echo "  make runners-logs        Follow the fleet's logs"
	@echo "  make runners-ps          Show fleet status"
	@echo "  make runner-env          Check/scaffold the ci-runners/.env file"
	@echo
	@echo "App dev loop:"
	@echo "  make portable-setup    Install tools and build in the checkout's .portable/"
	@echo "                         Install the pinned Apple Silicon development environment"
	@echo "  make portable-setup-offline  Reinstall and build from drive caches, with networking blocked"
	@echo "  make portable-verify-offline Test a clean install/build with networking and host caches blocked"
	@echo "  make portable-local-ai-setup Install LM Studio and pinned Qwen models (about 72 GB)"
	@echo "  make portable-model      Print a downloaded model path selected for this Mac's RAM"
	@echo "  make portable-local-ai-library  Install the optional expanded model collection (197 GB)"
	@echo "  make portable-local-ai-runtimes Install pinned GGUF/MLX inference runtimes"
	@echo "  make portable-local-ai-enable Start drive engines automatically with portable-run"
	@echo "  make portable-local-ai-disable Stop starting drive engines; remove their Copse settings"
	@echo "  make portable-lm-studio        Install cached LM Studio into /Applications and launch"
	@echo "  make portable-claude / portable-codex  Launch the drive's coding CLIs"
	@echo "  make portable-shell    Develop using the installed portable tools"
	@echo "  make portable-run      Launch the prepared portable build"
	@echo "  make deps              Sync dependencies to their content fingerprint"
	@echo "  make build             Sync dependencies and dist/ by content"
	@echo "  make run               deps -> build (if changed) -> start the app"
	@echo "  make run-dev           deps -> watch-build + launch against the ~/.copse-dev profile"
	@echo "  make clean             Remove dist/ and dev-sync fingerprints"
	@echo
	@echo "Diagnostics:"
	@echo "  make check-tools       Verify docker/compose/git are installed & running"
	@echo "  make check-node        Verify Node satisfies engines (>=$(NODE_MIN_MAJOR).$(NODE_MIN_MINOR))"
	@echo
	@echo "Examples:"
	@echo "  make runners                      # bring the fleet up on this machine"
	@echo "  make runners-reprovision          # clean-rebuild the fleet (after a repull)"
	@echo "  make runners RUNNERS=5             # 5 runners"
	@echo "  make run                           # sync deps+build, then launch"
	@echo "  make run-dev                       # watch-build against a separate dev profile"

# ============================================================================
# 1) Docker CI runners
# ============================================================================

# --- tooling preflight ------------------------------------------------------
.PHONY: check-tools
check-tools:
	@fail=0; \
	if ! command -v $(DOCKER) >/dev/null 2>&1; then \
	  echo "ERROR: docker is not installed. See https://docs.docker.com/get-docker/" >&2; \
	  fail=1; \
	elif ! $(DOCKER) info >/dev/null 2>&1; then \
	  echo "ERROR: the Docker daemon isn't running (or you lack permission)." >&2; \
	  echo "       Start Docker Desktop / the docker service and retry." >&2; \
	  fail=1; \
	fi; \
	if ! $(COMPOSE) version >/dev/null 2>&1; then \
	  echo "ERROR: '$(COMPOSE)' is unavailable. Install the Docker Compose v2 plugin" >&2; \
	  echo "       (bundled with Docker Desktop) or the legacy docker-compose binary." >&2; \
	  fail=1; \
	fi; \
	if ! command -v git >/dev/null 2>&1; then \
	  echo "ERROR: git is not installed." >&2; \
	  fail=1; \
	fi; \
	if [ "$$fail" -ne 0 ]; then exit 1; fi; \
	echo "==> Tooling OK: $$($(DOCKER) --version), $$($(COMPOSE) version | head -n1)"

# --- .env preflight ---------------------------------------------------------
# Ensures the tier's .env exists (scaffolding it from .env.example on first run)
# and that the credentials the entrypoint requires are actually filled in. On
# any gap it prints exactly what to set and stops — no half-provisioned fleet.
.PHONY: runner-env
runner-env:
	@env_file="$(RUNNER_DIR)/.env"; \
	example="$(RUNNER_DIR)/.env.example"; \
	if [ ! -f "$$env_file" ]; then \
	  echo "==> $$env_file not found — creating it from $$example"; \
	  cp "$$example" "$$env_file"; \
	  echo; \
	  echo "ACTION REQUIRED: edit $$env_file and set your credentials, then re-run make:"; \
	  echo "  GITHUB_URL    the repo/org URL the runners attach to"; \
	  echo "  ACCESS_TOKEN  a GitHub PAT that can register runners"; \
	  echo "                (classic PAT: 'repo' scope; fine-grained: Administration R/W)"; \
	  echo "                — or set RUNNER_TOKEN to a pre-fetched registration token."; \
	  exit 1; \
	fi; \
	set -a; . "$$env_file"; set +a; \
	missing=0; \
	if [ -z "$${GITHUB_URL:-}" ]; then \
	  echo "ERROR: GITHUB_URL is not set in $$env_file (e.g. https://github.com/owner/repo)." >&2; \
	  missing=1; \
	fi; \
	if [ -z "$${ACCESS_TOKEN:-}" ] && [ -z "$${RUNNER_TOKEN:-}" ]; then \
	  echo "ERROR: set ACCESS_TOKEN (a PAT) or RUNNER_TOKEN (a registration token) in $$env_file." >&2; \
	  echo "       Classic PAT needs 'repo' scope; fine-grained needs Administration -> Read & write." >&2; \
	  missing=1; \
	fi; \
	if [ "$$missing" -ne 0 ]; then exit 1; fi; \
	echo "==> .env OK ($$env_file): GITHUB_URL set, credentials present."

# --- provision / build / reprovision ---------------------------------------
# One unified fleet, so each target acts on ci-runners/ directly. A command-line
# `RUNNERS=N` overrides the default scale.

# Bring the fleet up. `up -d --build --pull always` (re)creates containers,
# rebuilds the image (pulling the latest base so the toolchain stays current),
# and scales to $(RUNNERS).
.PHONY: runners
runners: check-tools runner-env
	@echo "==> Provisioning $(RUNNERS) runner(s) from $(RUNNER_DIR)…"
	$(COMPOSE_IN_DIR) up -d --build --pull always --scale runner=$(RUNNERS)
	@echo "==> Fleet up. Follow logs with:  make runners-logs"

# Rebuild the image without touching running containers (pull latest base).
.PHONY: runners-build
runners-build: check-tools
	@echo "==> Building the runner image (pulling latest base)…"
	$(COMPOSE_IN_DIR) build --pull

# Clean reprovision: tear the fleet down, rebuild the image from scratch (no
# layer cache, fresh base) so new prefetched package inputs are picked up, then
# bring it back up. This is the "I just repulled / my runners are stale" button.
.PHONY: runners-reprovision
runners-reprovision: check-tools runner-env
	@echo "==> Reprovisioning the fleet (down → build --no-cache → up)…"
	$(COMPOSE_IN_DIR) down --remove-orphans
	$(COMPOSE_IN_DIR) build --no-cache --pull
	$(COMPOSE_IN_DIR) up -d --scale runner=$(RUNNERS)
	@echo "==> Fleet reprovisioned ($(RUNNERS) runner(s))."

# Restart the current containers in place (no rebuild, no re-scale).
.PHONY: runners-restart
runners-restart: check-tools
	@echo "==> Restarting the fleet…"
	$(COMPOSE_IN_DIR) restart

.PHONY: runners-down
runners-down: check-tools
	@echo "==> Stopping & removing the fleet…"
	$(COMPOSE_IN_DIR) down

.PHONY: runners-logs
runners-logs:
	@$(COMPOSE_IN_DIR) logs -f

.PHONY: runners-ps
runners-ps:
	@$(COMPOSE_IN_DIR) ps

# ============================================================================
# 2) App dev loop: deps -> build -> run
# ============================================================================

# --- portable development environment (docs/portable-development.md) -------
PORTABLE_ROOT ?= .portable
MODEL_TIER ?= auto
MODEL_MANIFEST ?= scripts/portable/collections/extended.tsv
.PHONY: portable-model
portable-model:
	@bash scripts/portable/model-path.sh "$(PORTABLE_ROOT)" "$(MODEL_TIER)"

.PHONY: portable-setup portable-setup-offline portable-verify-offline portable-local-ai-setup portable-local-ai-setup-offline portable-shell portable-run
portable-setup:
	@bash scripts/portable/setup.sh "$(PORTABLE_ROOT)"

portable-setup-offline:
	@bash scripts/portable/setup.sh --offline "$(PORTABLE_ROOT)"

portable-verify-offline:
	@bash "$(PORTABLE_ROOT)/portable-dev" verify-offline

portable-local-ai-setup:
	@bash scripts/portable/local-ai-setup.sh "$(PORTABLE_ROOT)"

portable-local-ai-setup-offline:
	@bash scripts/portable/local-ai-setup.sh --offline "$(PORTABLE_ROOT)"

.PHONY: portable-local-ai-library portable-local-ai-library-offline portable-local-ai-runtimes portable-local-ai-runtimes-offline
portable-local-ai-library:
	@bash scripts/portable/model-library.sh "$(PORTABLE_ROOT)" "$(MODEL_MANIFEST)"

portable-local-ai-library-offline:
	@bash scripts/portable/model-library.sh --offline "$(PORTABLE_ROOT)" "$(MODEL_MANIFEST)"

portable-local-ai-runtimes:
	@bash scripts/portable/runtime-setup.sh "$(PORTABLE_ROOT)"

portable-local-ai-runtimes-offline:
	@bash scripts/portable/runtime-setup.sh --offline "$(PORTABLE_ROOT)"

.PHONY: portable-local-ai-enable portable-local-ai-disable portable-local-ai-serve
portable-local-ai-enable:
	@bash "$(PORTABLE_ROOT)/portable-dev" local-ai-enable

portable-local-ai-disable:
	@bash "$(PORTABLE_ROOT)/portable-dev" local-ai-disable

portable-local-ai-serve:
	@bash "$(PORTABLE_ROOT)/portable-dev" local-ai-serve

.PHONY: portable-lm-studio portable-lm-studio-install portable-claude portable-codex
portable-lm-studio:
	@bash scripts/portable/launch-lm-studio.sh "$(PORTABLE_ROOT)"

portable-lm-studio-install:
	@bash scripts/portable/launch-lm-studio.sh "$(PORTABLE_ROOT)" install

portable-claude:
	@bash "$(PORTABLE_ROOT)/portable-dev" claude

portable-codex:
	@bash "$(PORTABLE_ROOT)/portable-dev" codex

portable-shell:
	@bash "$(PORTABLE_ROOT)/portable-dev" shell

portable-run:
	@bash "$(PORTABLE_ROOT)/portable-dev" run

# --- node preflight ---------------------------------------------------------
.PHONY: check-node
check-node:
	@$(USE_NVM); \
	if ! command -v node >/dev/null 2>&1; then \
	  echo "ERROR: node is not installed (need >=$(NODE_MIN_MAJOR).$(NODE_MIN_MINOR); see .nvmrc)." >&2; \
	  exit 1; \
	fi; \
	ver="$$(node -p 'process.versions.node')"; \
	major="$${ver%%.*}"; rest="$${ver#*.}"; minor="$${rest%%.*}"; \
	if [ "$$major" -lt "$(NODE_MIN_MAJOR)" ] || { [ "$$major" -eq "$(NODE_MIN_MAJOR)" ] && [ "$$minor" -lt "$(NODE_MIN_MINOR)" ]; }; then \
	  echo "ERROR: Node $$ver is too old — need >=$(NODE_MIN_MAJOR).$(NODE_MIN_MINOR) (see .nvmrc). Try 'nvm use'." >&2; \
	  exit 1; \
	fi; \
	echo "==> Node $$ver OK."

# --- dependencies -----------------------------------------------------------
# Reinstall only when package inputs or the active Node ABI differ from the
# last successful install. `pnpm install --frozen-lockfile` is lockfile-exact.
#
# Project `.npmrc` sets `ignore-scripts=false`, but an inherited
# `npm_config_ignore_scripts=true` (Copse agent shells, hardened user npmrc)
# overrides it and skips postinstall — node-pty's spawn-helper stays non-
# executable and the integrated terminal fails with posix_spawnp. Force scripts
# on for this install, matching `.github/actions/setup/action.yml`.
#
# On macOS, the sync script renames an old node_modules before deleting it so
# filesystem metadata writers cannot repopulate the install destination while
# it is being cleared.
.PHONY: deps
deps: check-node
	@$(USE_NVM); $(DEV_SYNC) deps

# --- build ------------------------------------------------------------------
# The sync script hashes every build input and the complete output tree. It writes state
# atomically only after successful install/build commands.
.PHONY: build
build: check-node
	@$(USE_NVM); $(DEV_SYNC) build

# --- run --------------------------------------------------------------------
# Sync deps, rebuild if needed (both via prerequisites), then launch the app.
.PHONY: run
run: build
	@echo "==> Starting the app…"
	@$(USE_NVM); pnpm start

# --- run (dev watcher) ------------------------------------------------------
# The watch-build loop, on its own persistent profile (`~/.copse-dev`, see
# `scripts/dev.mts`) so it never shares threads, settings, or Electron's
# single-instance lock with `make run`. Only `deps` is a prerequisite: dev.mts
# builds every bundle itself before the first launch and then watches, so
# pre-building through `make build` would do the same work twice and leave a
# one-shot fingerprint the watcher immediately invalidates.
.PHONY: run-dev
run-dev: deps
	@echo "==> Starting the dev watcher…"
	@$(USE_NVM); pnpm run dev

# --- cleanup ----------------------------------------------------------------
.PHONY: clean
clean:
	@echo "==> Removing dist/ and dev-sync fingerprints…"
	@rm -rf dist .tmp/dev-dependencies.fingerprint .tmp/dev-build.fingerprint \
		.tmp/dev-build-outputs.fingerprint .tmp/node_modules-old.*
