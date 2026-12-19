import type { LLMMessage } from './wire-types.ts'

/**
 * Deterministic secret redaction for the outbound REMOTE-LLM request path (#518).
 *
 * Copse can call third-party/cloud models (Anthropic, OpenAI, OpenRouter, other
 * OpenAI-compatible cloud providers). Tool results and conversation text can
 * easily contain credentials a user never meant to share with a third party —
 * a `cat .env`, a leaked CI log, an `Authorization:` header in a captured
 * request. This module scrubs known high-signal secret shapes BEFORE they leave
 * the device for a remote provider, replacing each match with a labelled
 * placeholder so the model still sees the surrounding structure.
 *
 * Design constraints:
 *  - Pure: `redactSecrets(text) -> text`, no I/O, no globals. Trivially testable.
 *  - Deterministic character matching only — never a model, never a network call.
 *  - Focused, well-anchored patterns to avoid mangling ordinary prose. We would
 *    rather miss an exotic credential than corrupt normal text/code, so each
 *    pattern keys off a distinctive prefix/structure with enough entropy that a
 *    false positive is implausible.
 *  - Local / on-device models are intentionally NOT redacted (the secret never
 *    leaves the machine), so redaction is wired in at the remote provider only.
 */

interface SecretPattern {
  /** Placeholder label, e.g. GITHUB_TOKEN -> `[REDACTED_GITHUB_TOKEN]`. */
  readonly label: string
  /** Global regex matching the secret shape. */
  readonly regex: RegExp
  /**
   * Optional rewrite: when the match contains a non-secret prefix that must be
   * preserved (e.g. the `Authorization: Bearer ` part), return the replacement
   * for the whole match. Defaults to the bare placeholder.
   */
  readonly replace?: (match: string, ...groups: string[]) => string
}

type SecretRedactor = SecretPattern | { readonly redact: (text: string) => string }

const placeholder = (label: string): string => `[REDACTED_${label}]`

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function redactLiteralSecrets(text: string, literalSecrets: readonly string[]): string {
  const literals = [...new Set(literalSecrets.filter((s) => s.trim().length >= 8))].sort(
    (a, b) => b.length - a.length,
  )
  let out = text
  for (const secret of literals) {
    out = out.replaceAll(new RegExp(escapeRegExp(secret), 'g'), placeholder('SECRET'))
  }
  return out
}

/** The old JWT shape, scanned by whole base64url runs rather than retrying
 * every `-eyJ` boundary against the same long suffix. A run is visited at most
 * once as a header, once as a payload and once as a signature. */
function redactJwtSecrets(text: string): string {
  const base64url = /[A-Za-z0-9_-]/
  const word = /[A-Za-z0-9_]/
  const runEnd = (start: number): number => {
    let end = start
    while (end < text.length && base64url.test(text[end] ?? '')) end++
    return end
  }
  const parts: string[] = []
  let copied = 0
  let index = 0
  while (index < text.length) {
    if (!base64url.test(text[index] ?? '')) {
      index++
      continue
    }
    let start = -1
    let end = index
    while (end < text.length && base64url.test(text[end] ?? '')) {
      if (
        start === -1 &&
        text.startsWith('eyJ', end) &&
        (end === 0 || !word.test(text[end - 1] ?? ''))
      )
        start = end
      end++
    }
    index = end
    if (start === -1 || end - start < 13 || text[end] !== '.') continue
    const payload = end + 1
    if (!text.startsWith('eyJ', payload)) continue
    const payloadEnd = runEnd(payload)
    if (payloadEnd - payload < 13 || text[payloadEnd] !== '.') continue
    const signature = payloadEnd + 1
    const signatureEnd = runEnd(signature)
    if (signatureEnd - signature < 10) continue
    parts.push(text.slice(copied, start), placeholder('JWT'))
    copied = signatureEnd
    index = signatureEnd
  }
  if (copied === 0) return text
  parts.push(text.slice(copied))
  return parts.join('')
}

// Patterns run in order. They are mutually distinctive, except that the
// `password:` rule below also covers a key or JWT that an earlier rule already
// replaced on such a line; it then relabels it, which hides nothing less.
const SECRET_PATTERNS: readonly SecretRedactor[] = [
  // GitHub fine-grained personal access tokens: `github_pat_` + 22 base62 + `_` +
  // 59 base62. Check this BEFORE the classic-token rule so the literal prefix is
  // not partially consumed.
  {
    label: 'GITHUB_TOKEN',
    regex: /\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\b/g,
  },
  // Classic GitHub tokens: ghp_ (PAT), gho_ (OAuth), ghu_ (user-to-server),
  // ghs_ (server-to-server), ghr_ (refresh). 36 base62 chars in current format,
  // but allow 30-255 to stay robust to length changes.
  {
    label: 'GITHUB_TOKEN',
    regex: /\bgh[pousr]_[A-Za-z0-9]{30,255}\b/g,
  },
  // Anthropic API keys: `sk-ant-` + body. Checked BEFORE the OpenAI rule so the
  // shared `sk-` prefix is attributed to the correct label.
  {
    label: 'ANTHROPIC_API_KEY',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  // OpenAI API keys: `sk-` optionally with a project segment (`sk-proj-`, etc.),
  // then a long base62 body. Require length to avoid matching short `sk-` prose.
  // The negative lookahead skips `sk-ant-` so it is not mislabelled as OpenAI.
  {
    label: 'OPENAI_API_KEY',
    regex: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  // AWS access key IDs: AKIA/ASIA/AGPA/AIDA/AROA/AIPA/ANPA/ANVA + 16 uppercase
  // base32. (Covers long-term and temporary credential id prefixes.)
  {
    label: 'AWS_ACCESS_KEY_ID',
    regex: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
  },
  // Google API keys: `AIza` + 35 url-safe base64 chars.
  {
    label: 'GOOGLE_API_KEY',
    regex: /\bAIza[A-Za-z0-9_-]{35}\b/g,
  },
  // Slack tokens: xoxb/xoxp/xoxa/xoxr/xoxs- + body.
  {
    label: 'SLACK_TOKEN',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  // PEM private-key blocks (RSA/EC/OPENSSH/DSA/PGP and the generic form). The
  // body can contain newlines, so match across lines up to the END marker.
  {
    label: 'PRIVATE_KEY',
    regex:
      /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  // JSON Web Tokens (Kubernetes service-account and OIDC id tokens, most cloud
  // session tokens): three base64url segments, the first two always opening with
  // `eyJ` (`{"`). Distinctive enough that ordinary text never matches.
  { redact: redactJwtSecrets },
  // kubeconfig credentials (`kubectl config view --raw`, a checked-out
  // `kubeconfig.staging`): a YAML key that only ever holds a secret, followed by
  // a long value that is the whole rest of the line and contains a digit, so
  // code such as `token: options.githubToken,` is left alone. Only horizontal
  // whitespace is matched, keeping the pattern linear on runs of blank lines.
  // The key and indentation are kept so the structure still reads.
  {
    label: 'KUBECONFIG_CREDENTIAL',
    regex:
      /^([ \t]*(?:-[ \t]+)?(?:client-key-data|token|id-token|refresh-token|access-token)[ \t]*:[ \t]*["']?)((?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,})(?=["']?[ \t]*$)/gm,
    replace: (_match, prefix: string): string => `${prefix}${placeholder('KUBECONFIG_CREDENTIAL')}`,
  },
  // A kubeconfig (or other YAML) `password:` entry. Passwords are often short
  // and need not contain a digit, so this takes any 8+ character value that is
  // the whole rest of the line, but not one that reads as code, a type, a
  // reference or a placeholder. These are left alone: a value with `$ ( ) { }`,
  // `[ ] < >` or `*` in it or a trailing `,` or `;` (`password: ${DB_PASSWORD}`,
  // `password: getPassword()`, `password: Optional[str]`, `password: <yours>`,
  // `password: ********`, `password: options.password,`), a bare word
  // (`password: hashedPassword`, `password: required`), a dotted path
  // (`password: process.env.DB_PASSWORD`) and a type name: all-letter PascalCase
  // (`password: SecretStr`) or a bit-width type (`password: Uint8Array`). An
  // all-letter password is missed: we would rather miss it than rewrite auth
  // code the agent is editing. PascalCase with other digits (`ChangeMe123`) is
  // still a password.
  {
    label: 'KUBECONFIG_CREDENTIAL',
    regex:
      /^([ \t]*(?:-[ \t]+)?password[ \t]*:[ \t]*["']?)(?![A-Za-z_]+["']?[ \t]*$)(?![A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+["']?[ \t]*$)(?!(?:[A-Z][a-z]+){2,}["']?[ \t]*$)(?![A-Z][a-z]*(?:8|16|32|64|128)[A-Z][A-Za-z]*["']?[ \t]*$)([^\s"'(){}$,;`<>[\]*]{8,})(?=["']?[ \t]*$)/gm,
    replace: (_match, prefix: string): string => `${prefix}${placeholder('KUBECONFIG_CREDENTIAL')}`,
  },
  // A quoted `password:` value with spaces in it, such as a passphrase
  // (`password: "correct horse battery staple"`). The rule above stops at
  // whitespace; this one needs a matching closing quote at the end of the line,
  // so prose and code with text after the string are left alone, and so are
  // templates (`password: "{{ vault_db_password }}"`, `"${DB_PASSWORD} x"`). The space
  // lookahead stops at the first blank, and the value cannot contain a quote,
  // so each line is read a bounded number of times and this stays linear.
  {
    label: 'KUBECONFIG_CREDENTIAL',
    regex:
      /^([ \t]*(?:-[ \t]+)?password[ \t]*:[ \t]*(["']))(?=[^ \t"'\r\n]*[ \t])([^"'\r\n{}$`]{8,})(?=\2[ \t]*$)/gm,
    replace: (_match, prefix: string): string => `${prefix}${placeholder('KUBECONFIG_CREDENTIAL')}`,
  },
  // npm/pnpm/yarn registry auth in an `.npmrc`: `//registry/:_authToken=…`,
  // `_auth=…`, `_password=…`. The value must be the rest of the line and contain
  // a digit, so code like `_auth = createAuthClient(config)` is left alone. The
  // registry prefix is kept.
  {
    label: 'NPM_TOKEN',
    regex:
      /((?:^|[ \t:])_(?:authToken|auth|password)[ \t]*=[ \t]*["']?)((?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,})(?=["']?[ \t]*$)/gm,
    replace: (_match, prefix: string): string => `${prefix}${placeholder('NPM_TOKEN')}`,
  },
  // Generic `Authorization: Bearer <token>` / `Authorization: Basic <token>`
  // headers. Preserve the header name + scheme, redact only the credential.
  // Require a token of reasonable length so ordinary "bearer of bad news" prose
  // does not match.
  {
    label: 'AUTHORIZATION_HEADER',
    regex: /(Authorization\s*:\s*(?:Bearer|Basic|token)\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (_match, prefix: string): string => `${prefix}${placeholder('AUTHORIZATION_HEADER')}`,
  },
]

/**
 * Replace every recognised secret in `text` with a labelled placeholder.
 * Returns the input unchanged when it contains no secrets (and short-circuits on
 * empty input). Pure and idempotent.
 */
export function redactSecrets(text: string, literalSecrets: readonly string[] = []): string {
  if (!text) return text
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    if ('redact' in pattern) {
      out = pattern.redact(out)
      continue
    }
    const { label, regex, replace } = pattern
    out = out.replace(regex, (match, ...args) => {
      if (replace) {
        // `args` ends with offset + full string; pass through only the captured
        // groups the replacer cares about.
        const groups = args.filter((a) => typeof a === 'string')
        return replace(match, ...groups)
      }
      return placeholder(label)
    })
  }
  return redactLiteralSecrets(out, literalSecrets)
}

/**
 * Apply {@link redactSecrets} to every text-bearing field of an outbound message
 * list: user text, image alt text is left alone, assistant text, tool-call
 * argument strings, and tool results (the most common secret carrier). Returns a
 * new array; inputs are not mutated. System/developer instructions are
 * app-authored, so they are passed through untouched.
 */
export function redactMessages(
  messages: LLMMessage[],
  literalSecrets: readonly string[] = [],
): LLMMessage[] {
  return messages.map((m): LLMMessage => {
    if (m.role === 'system' || m.role === 'developer' || m.role === 'provider_state') return m
    if (m.role === 'user') {
      if (typeof m.content === 'string')
        return { role: 'user', content: redactSecrets(m.content, literalSecrets) }
      return {
        role: 'user',
        content: m.content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: redactSecrets(part.text, literalSecrets) }
            : part,
        ),
      }
    }
    if (m.role === 'assistant') {
      if (typeof m.content === 'string')
        return { role: 'assistant', content: redactSecrets(m.content, literalSecrets) }
      return {
        role: 'assistant',
        content: m.content.map((tc) => ({
          ...tc,
          args: redactToolArgs(tc.args, literalSecrets),
        })),
      }
    }
    // role === 'tool'
    return {
      role: 'tool',
      toolResults: m.toolResults.map((tr) => ({
        ...tr,
        result: redactSecrets(tr.result, literalSecrets),
      })),
    }
  })
}

/**
 * Redact secrets inside structured tool-call arguments. We can only scrub string
 * leaves, so walk the value and rewrite strings; non-string leaves pass through.
 * Serialising to JSON would also catch secrets, but rebuilding the structure
 * keeps the shape the provider expects.
 */
function redactToolArgs(args: unknown, literalSecrets: readonly string[]): unknown {
  if (typeof args === 'string') return redactSecrets(args, literalSecrets)
  if (Array.isArray(args)) return args.map((value) => redactToolArgs(value, literalSecrets))
  if (args && typeof args === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(args)) out[k] = redactToolArgs(v, literalSecrets)
    return out
  }
  return args
}
