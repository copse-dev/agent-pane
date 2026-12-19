import { withoutSandboxWrapTmpPin } from '../../project-sandbox/tmp-env.ts'
import { PROVIDER_ENV_VARS } from '../providers/env-key-detection.ts'

/**
 * Env vars that must not reach renderer/agent-driven child processes (PTY, run_shell,
 * unsandboxed retries). These are LLM/provider credentials the main process holds;
 * leaking them into a subprocess env makes them directly exfiltratable, especially on
 * an unsandboxed retry with full network (issue #108).
 *
 * The explicit set is derived from {@link PROVIDER_ENV_VARS} so a newly added
 * provider key cannot be forgotten here the way `CURSOR_API_KEY` was.
 */

/**
 * Provider keys that are not in {@link PROVIDER_ENV_VARS} but are still Copse-held
 * LLM credentials (legacy aliases, extra-provider leftovers, Cursor session cookies).
 * `GITHUB_TOKEN` is intentionally absent — tools such as `gh` need it.
 */
const EXTRA_SECRET_ENV_KEYS = [
  'OPENAI_API_BASE',
  'AZURE_OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'COHERE_API_KEY',
  'XAI_API_KEY',
  'PARALLEL_API_KEY',
  'CURSOR_SESSION_TOKEN',
  'WORKOS_CURSOR_SESSION_TOKEN',
] as const

const SECRET_ENV_KEYS = new Set<string>([
  ...Object.values(PROVIDER_ENV_VARS).flat(),
  ...EXTRA_SECRET_ENV_KEYS,
])

/**
 * Provider-credential patterns — defence in depth for LLM keys not in the explicit
 * list above (e.g. `ANTHROPIC_AUTH_TOKEN`, `CURSOR_SESSION_TOKEN`). Deliberately
 * scoped to known LLM/provider prefixes so legitimate tool tokens (GITHUB_TOKEN,
 * NPM_TOKEN, AWS_*) still reach subprocesses that need them.
 */
const SECRET_NAME_PATTERN =
  /^(?:ANTHROPIC|OPENAI|AZURE_OPENAI|GEMINI|GOOGLE|MISTRAL|GROQ|TOGETHER|FIREWORKS|COHERE|DEEPSEEK|OPENROUTER|PERPLEXITY|PARALLEL|XAI|HUGGINGFACE|HF|LM_?STUDIO|CURSOR|WORKOS_CURSOR)_.*(?:API_KEY|AUTH_TOKEN|API_TOKEN|SECRET|SESSION_TOKEN)$/i

function isSecretEnvKey(key: string): boolean {
  return SECRET_ENV_KEYS.has(key) || SECRET_NAME_PATTERN.test(key)
}

/**
 * Build a string env for subprocesses spawned on behalf of the renderer (no LLM secrets).
 *
 * Also drops the `CLAUDE_CODE_TMPDIR` an in-flight ASRT wrap pins in
 * `process.env` (#4149): an unsandboxed Claude Code started meanwhile would
 * otherwise keep its own temp files in a directory every sandboxed command can
 * write. Sandboxed spawns set their temp variables afterwards.
 */
export function envForRendererChildProcess(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(withoutSandboxWrapTmpPin(base))) {
    if (value === undefined || isSecretEnvKey(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Tool and cloud credentials a command inherits from the user's environment:
 * forge tokens, AWS keys, registry tokens and the like. {@link envForRendererChildProcess}
 * keeps these because an approved command outside the sandbox (`gh`, `aws`,
 * `npm publish`) needs them. A command contained in the project sandbox has no
 * network, so it has no legitimate use for them, and a contained command the
 * harm gate wrongly passed could still print them, write them into the
 * workspace (`env > debug.txt`) or hand them to the next approved step.
 */
const CREDENTIAL_ENV_KEYS = new Set<string>([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITHUB_PAT',
  'GITLAB_TOKEN',
  'GITLAB_PRIVATE_TOKEN',
  'CI_JOB_TOKEN',
  'BITBUCKET_TOKEN',
  'GITEA_TOKEN',
  'FORGEJO_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'AZURE_STORAGE_KEY',
  'ARM_CLIENT_SECRET',
  'ARM_ACCESS_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'PYPI_TOKEN',
  'TWINE_PASSWORD',
  'UV_PUBLISH_TOKEN',
  'POETRY_PYPI_TOKEN_PYPI',
  'GEM_HOST_API_KEY',
  'DOCKER_PASSWORD',
  'DOCKER_AUTH_CONFIG',
  'HF_TOKEN',
  'VAULT_TOKEN',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'BW_SESSION',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'PGPASSWORD',
  'MYSQL_PWD',
  // Decrypt a checked-in encrypted credentials file offline, with no network.
  'RAILS_MASTER_KEY',
  'SOPS_AGE_KEY',
])

/**
 * Names that hold a credential by convention (`GHCR_PAT`, `SENTRY_AUTH_TOKEN`,
 * `DB_PASSWORD`, `SMTP_PASS`, `STRIPE_SECRET_KEY`). The suffix must follow `_`
 * or start the name (`_PASS` and `_PWD` must follow `_`), so `PWD` itself and
 * `*_FILE` / `*_PATH` locations are kept.
 */
const CREDENTIAL_NAME_PATTERN =
  /(?:^|_)(?:TOKEN|SECRET|SECRET_KEY|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|MASTER_KEY|SIGNING_KEY|ENCRYPTION_KEY|PAT|CREDENTIALS?)$|_(?:PASS|PWD)$/i

/**
 * Names whose value is the secret itself, so a flag-shaped value such as
 * `DB_PASSWORD=1` is still a password. Token and key names can be switches
 * (`HF_HUB_DISABLE_IMPLICIT_TOKEN=1`); these cannot.
 */
const SECRET_VALUE_NAME_PATTERN =
  /(?:^|_)(?:SECRET|SECRET_KEY|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|MASTER_KEY|SIGNING_KEY|ENCRYPTION_KEY)$|_(?:PASS|PWD)$/i

/**
 * Families named by prefix: 1Password CLI sessions (`OP_SESSION_<account>`),
 * Terraform host tokens (`TF_TOKEN_<host>`) and npm's own config spelling of
 * registry auth (`npm_config__authToken`, `npm_config_//host/:_auth`).
 */
const CREDENTIAL_PREFIX_PATTERN = /^(?:OP_SESSION_|TF_TOKEN_)|^npm_config_.*_auth(?:token)?$/i

/**
 * A URL carrying `user:password@`, including one embedded in a larger value.
 * Scan separators instead of retrying a variable-length scheme at every letter:
 * a long ordinary env value must not stall the main process during spawn.
 */
function hasPasswordUrl(value: string): boolean {
  let separator = value.indexOf('://')
  while (separator !== -1) {
    let hasSchemeLetter = false
    for (let i = separator - 1; i >= 0; i -= 1) {
      const char = value.charAt(i)
      if (!/[a-z0-9+.-]/i.test(char)) break
      if (/[a-z]/i.test(char)) hasSchemeLetter = true
    }
    if (hasSchemeLetter) {
      let passwordStart = -1
      for (let i = separator + 3; i < value.length; i += 1) {
        const char = value.charAt(i)
        if (/\s/.test(char) || char === '/') break
        if (char === '@') {
          if (passwordStart !== -1 && i > passwordStart) return true
          break
        }
        if (char === ':' && passwordStart === -1) passwordStart = i + 1
      }
    }
    // Each scheme and authority scan ends at a slash (or sooner), so separate
    // separators cannot repeatedly scan the same long suffix.
    separator = value.indexOf('://', separator + 3)
  }
  return false
}

/** `GIT_CONFIG_KEY_<n>` names that make the paired value a credential. */
const GIT_CONFIG_CREDENTIAL_KEY = /(?:extraheader|credential|askpass|password|token)/i

/** A switch such as `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` shares the shape but holds no secret. */
const FLAG_VALUE = /^(?:|0|1|true|false|yes|no|on|off)$/i

/**
 * Whether a variable carries a tool or cloud credential that contained commands
 * must not see. This is a best-effort name list, not an allowlist: contained
 * builds need most of the environment, so an unusual name can still get through.
 */
export function isCredentialEnvKey(key: string, value: string): boolean {
  if (hasPasswordUrl(value)) return true
  // A named credential or password is one whatever its value: `GITHUB_TOKEN=false`,
  // `PGPASSWORD=1` and `DB_PASSWORD=true` are still stripped.
  if (CREDENTIAL_ENV_KEYS.has(key.toUpperCase()) || SECRET_VALUE_NAME_PATTERN.test(key)) return true
  // Only the token and key name heuristics yield to a flag-shaped value, so
  // switches such as `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` survive.
  if (FLAG_VALUE.test(value.trim())) return false
  return CREDENTIAL_NAME_PATTERN.test(key) || CREDENTIAL_PREFIX_PATTERN.test(key)
}

/**
 * The env for a command contained in the project sandbox: the final, merged
 * env with every inherited tool and cloud credential removed, including tokens
 * a caller's overlay copied from `process.env`. LLM keys are already gone via
 * {@link envForRendererChildProcess}; this strips them again so the function is
 * safe on any env. The optional caller overlay is merged BEFORE filtering, so
 * neither env source can put an inherited credential back. Explicit issued
 * scoped credentials must be injected afterwards at their own validated boundary;
 * this helper has no keep-list or credential exemption. Git config entries are
 * filtered as complete key/value pairs and reindexed, so stripping an auth
 * header or credential never leaves Git with a missing configuration value.
 */
export function envForContainedChildProcess(
  base: NodeJS.ProcessEnv,
  overlay?: NodeJS.ProcessEnv,
): Record<string, string> {
  const env = { ...base, ...overlay }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    // The opaque CLI config string can carry credentials and outranks the
    // separately issued scoped Git config. It must never cross this boundary.
    if (key === 'GIT_CONFIG_PARAMETERS') continue
    if (key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) continue
    if (isSecretEnvKey(key) || isCredentialEnvKey(key, value)) continue
    out[key] = value
  }
  const rawCount = env['GIT_CONFIG_COUNT']
  if (rawCount !== undefined) {
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN
    let kept = 0
    if (Number.isSafeInteger(count)) {
      // Iterate present keys rather than the untrusted count, which may be huge.
      const indices = Object.keys(env)
        .flatMap((key) => {
          const index = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/.exec(key)?.[1]
          return index !== undefined && Number(index) < count ? [index] : []
        })
        .sort((a, b) => Number(a) - Number(b))
      for (const index of indices) {
        const key = env[`GIT_CONFIG_KEY_${index}`]
        const value = env[`GIT_CONFIG_VALUE_${index}`]
        if (key === undefined || value === undefined) continue
        if (
          GIT_CONFIG_CREDENTIAL_KEY.test(key) ||
          isCredentialEnvKey(`GIT_CONFIG_KEY_${index}`, key) ||
          isCredentialEnvKey(`GIT_CONFIG_VALUE_${index}`, value)
        )
          continue
        out[`GIT_CONFIG_KEY_${String(kept)}`] = key
        out[`GIT_CONFIG_VALUE_${String(kept)}`] = value
        kept += 1
      }
    }
    out['GIT_CONFIG_COUNT'] = String(kept)
  }
  return out
}
