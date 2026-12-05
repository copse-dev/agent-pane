import { sha256Hex } from '@copse/std/sha256.ts'
import { WORKER_BASE_IMAGE } from '../container-runtime/worker-image-files.ts'
import { MACHINE_GATEWAY_SCRIPT } from './machine-gateway-script.ts'
import { MACHINE_WATCHDOG_SCRIPT } from './machine-watchdog-script.ts'

/**
 * The image a Copse machine runs (`docs/plans/harness-worker-roadmap.md`, R8
 * step 1). One image serves both containers: the worker runs `sshd` for the R3
 * SSH worker, and the gateway runs the script in `machine-gateway-script.ts`.
 *
 * Nothing secret is baked in. The worker's authorized key, its host key and the
 * egress rules are copied into each container before it starts.
 */

/** The account the app logs in as, and that the R3 worker runs under. */
export const MACHINE_USER = 'copse'
/** Where the worker's `sshd` listens inside the internal network. */
export const MACHINE_WORKER_SSH_PORT = 22
/** Where the gateway listens for SSH, forwarded to the worker. */
export const MACHINE_GATEWAY_SSH_PORT = 2222
/** Where the gateway's proxy listens on the internal network. */
export const MACHINE_GATEWAY_PROXY_PORT = 3128
/** The worker's name on the internal network, which the gateway dials. */
export const MACHINE_WORKER_ALIAS = 'worker'
/** The gateway's name on the internal network, which the worker's proxy settings name. */
export const MACHINE_GATEWAY_ALIAS = 'gateway'
/** Files copied into a container before it starts. */
export const MACHINE_CONFIG_DIR = '/etc/copse'

const PROXY_URL = `http://${MACHINE_GATEWAY_ALIAS}:${String(MACHINE_GATEWAY_PROXY_PORT)}`

export const MACHINE_SSHD_CONFIG = `# A Copse machine's worker (R8). Key login as ${MACHINE_USER} only.
Port ${String(MACHINE_WORKER_SSH_PORT)}
HostKey ${MACHINE_CONFIG_DIR}/ssh_host_ed25519_key
AuthorizedKeysFile ${MACHINE_CONFIG_DIR}/authorized_keys
AllowUsers ${MACHINE_USER}
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
GatewayPorts no
AllowStreamLocalForwarding local
AllowTcpForwarding local
StrictModes no
PidFile /run/sshd.pid
# Every session, and so the R3 worker, goes out through the gateway or not at all.
SetEnv HTTPS_PROXY=${PROXY_URL} HTTP_PROXY=${PROXY_URL} https_proxy=${PROXY_URL} http_proxy=${PROXY_URL} NO_PROXY=127.0.0.1,localhost,::1 NODE_USE_ENV_PROXY=1
`

export const MACHINE_ENTRYPOINT = `#!/bin/sh
# A Copse machine container (R8). "worker" runs sshd; "gateway" runs the proxy.
set -eu
case "\${1:-}" in
  worker)
    test -s ${MACHINE_CONFIG_DIR}/authorized_keys
    test -s ${MACHINE_CONFIG_DIR}/ssh_host_ed25519_key
    chmod 0600 ${MACHINE_CONFIG_DIR}/ssh_host_ed25519_key
    chmod 0644 ${MACHINE_CONFIG_DIR}/authorized_keys
    mkdir -p /run/sshd
    # The watchdog runs sshd and holds the machine's idle and lifetime limits.
    exec node /opt/copse/watchdog.cjs
    ;;
  gateway)
    # The container runs as nobody with every capability dropped (docker-machines.ts).
    exec node /opt/copse/gateway.cjs
    ;;
  *)
    echo "usage: entrypoint worker|gateway" >&2
    exit 64
    ;;
esac
`

export const MACHINE_DOCKERFILE = `# A Copse machine (docs/plans/harness-worker-roadmap.md, R8).
ARG BASE_IMAGE=${WORKER_BASE_IMAGE}
FROM \${BASE_IMAGE}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \\
    && apt-get install -y --no-install-recommends \\
      ca-certificates \\
      git \\
      openssh-server \\
      procps \\
      ripgrep \\
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
# A locked account ("!") refuses key logins too; "*" has no password and is not locked.
RUN useradd --create-home --uid 1001 --shell /bin/bash ${MACHINE_USER} \\
    && usermod --password '*' ${MACHINE_USER}
COPY sshd_config ${MACHINE_CONFIG_DIR}/sshd_config
COPY gateway.cjs watchdog.cjs /opt/copse/
COPY entrypoint.sh /usr/local/bin/copse-machine
RUN chmod 0644 ${MACHINE_CONFIG_DIR}/sshd_config /opt/copse/gateway.cjs /opt/copse/watchdog.cjs \\
    && chmod 0755 /usr/local/bin/copse-machine
ENTRYPOINT ["/usr/local/bin/copse-machine"]
`

/** The build context, by file name. */
export function machineImageFiles(): Record<string, string> {
  return {
    Dockerfile: MACHINE_DOCKERFILE,
    sshd_config: MACHINE_SSHD_CONFIG,
    'gateway.cjs': MACHINE_GATEWAY_SCRIPT,
    'watchdog.cjs': MACHINE_WATCHDOG_SCRIPT,
    'entrypoint.sh': MACHINE_ENTRYPOINT,
  }
}

/** The image tag: one per content, so a new Copse with a new image never reuses an old one. */
export function machineImageTag(files: Record<string, string> = machineImageFiles()): string {
  const digest = sha256Hex(
    JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  )
  return `copse-machine:${digest.slice(0, 16)}`
}
