import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { envForContainedChildProcess, envForRendererChildProcess } from './child-process-env.ts'

describe('envForRendererChildProcess', () => {
  it('strips LLM API keys from the child environment', () => {
    const env = envForRendererChildProcess({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      HOME: '/Users/me',
    })
    assert.equal(env['PATH'], '/usr/bin')
    assert.equal(env['HOME'], '/Users/me')
    assert.equal(env['ANTHROPIC_API_KEY'], undefined)
    assert.equal(env['OPENAI_API_KEY'], undefined)
  })

  it('strips other LLM provider keys by name and pattern', () => {
    const env = envForRendererChildProcess({
      PATH: '/usr/bin',
      GEMINI_API_KEY: 'g',
      GROQ_API_KEY: 'q',
      TOGETHER_API_KEY: 't',
      FIREWORKS_API_KEY: 'f',
      MISTRAL_API_KEY: 'm',
      OPENROUTER_API_KEY: 'o',
      PARALLEL_API_KEY: 'p',
      CURSOR_API_KEY: 'cursor-secret',
      CURSOR_SESSION_TOKEN: 'cursor-session',
      WORKOS_CURSOR_SESSION_TOKEN: 'workos-session',
      LM_API_TOKEN: 'lm-token',
      ANTHROPIC_AUTH_TOKEN: 'a', // caught by the provider pattern, not the list
    })
    assert.equal(env['PATH'], '/usr/bin')
    assert.equal(env['GEMINI_API_KEY'], undefined)
    assert.equal(env['GROQ_API_KEY'], undefined)
    assert.equal(env['TOGETHER_API_KEY'], undefined)
    assert.equal(env['FIREWORKS_API_KEY'], undefined)
    assert.equal(env['MISTRAL_API_KEY'], undefined)
    assert.equal(env['OPENROUTER_API_KEY'], undefined)
    assert.equal(env['PARALLEL_API_KEY'], undefined)
    assert.equal(env['CURSOR_API_KEY'], undefined)
    assert.equal(env['CURSOR_SESSION_TOKEN'], undefined)
    assert.equal(env['WORKOS_CURSOR_SESSION_TOKEN'], undefined)
    assert.equal(env['LM_API_TOKEN'], undefined)
    assert.equal(env['ANTHROPIC_AUTH_TOKEN'], undefined)
  })

  it('keeps non-LLM tool tokens that subprocesses legitimately need', () => {
    const env = envForRendererChildProcess({
      GITHUB_TOKEN: 'gh',
      NPM_TOKEN: 'npm',
      AWS_ACCESS_KEY_ID: 'aws',
    })
    assert.equal(env['GITHUB_TOKEN'], 'gh')
    assert.equal(env['NPM_TOKEN'], 'npm')
    assert.equal(env['AWS_ACCESS_KEY_ID'], 'aws')
  })

  // Regression for #579: the strip must be applied to the *base* env, never as an
  // overlay. A stripped env spread on top of a full one does NOT remove a secret key —
  // the base value survives. This is exactly how the sandboxed/PTY spawn paths in
  // project-sandbox/spawn.ts leaked despite their callers passing a scrubbed env.
  it('as an overlay it does NOT remove a secret already in the base (the bug)', () => {
    const full = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-secret' }
    const stripped = envForRendererChildProcess({ PATH: '/usr/bin' })
    // The wrong pattern: full env as base, stripped env overlaid on top.
    const merged: Record<string, string> = { ...full, ...stripped }
    assert.equal(merged['ANTHROPIC_API_KEY'], 'sk-ant-secret')
  })

  it('as the base the secret is gone even when an explicit opt-in env is overlaid', () => {
    const full = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-secret' }
    // The correct pattern: scrub the base first, then overlay opts.env.
    const merged: Record<string, string> = {
      ...envForRendererChildProcess(full),
      GIT_AUTHOR_NAME: 'Copse',
    }
    assert.equal(merged['ANTHROPIC_API_KEY'], undefined)
    assert.equal(merged['PATH'], '/usr/bin')
    assert.equal(merged['GIT_AUTHOR_NAME'], 'Copse')
  })
})

describe('envForContainedChildProcess', () => {
  it('drops forge, cloud and registry credentials by name and by shape', () => {
    const env = envForContainedChildProcess({
      PATH: '/usr/bin',
      HOME: '/Users/me',
      GITHUB_TOKEN: 'g',
      GH_TOKEN: 'g',
      AWS_ACCESS_KEY_ID: 'AKIA',
      AWS_SECRET_ACCESS_KEY: 's',
      AWS_SESSION_TOKEN: 't',
      NPM_TOKEN: 'n',
      GHCR_PAT: 'p',
      SENTRY_AUTH_TOKEN: 's',
      DB_PASSWORD: 'pw',
      STRIPE_SECRET_KEY: 'sk',
      ANTHROPIC_API_KEY: 'sk-ant',
    })
    assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/Users/me' })
  })

  it('keeps settings that only look like credentials', () => {
    const env = envForContainedChildProcess({
      AWS_REGION: 'eu-west-2',
      AWS_PROFILE: 'dev',
      AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/token',
      HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      PATH: '/usr/bin',
      KUBECONFIG: './kubeconfig.staging',
    })
    assert.equal(Object.keys(env).length, 7)
  })

  it('drops credential names with no underscore, prefix families and password URLs', () => {
    const env = envForContainedChildProcess({
      PATH: '/usr/bin',
      PGPASSWORD: 'p',
      MYSQL_PWD: 'p',
      SMTP_PASS: 'p',
      GPG_PASSPHRASE: 'p',
      BW_SESSION: 's',
      OP_SESSION_myteam: 's',
      TF_TOKEN_app_terraform_io: 't',
      RAILS_MASTER_KEY: 'k',
      SOPS_AGE_KEY: 'k',
      AZURE_STORAGE_KEY: 'k',
      npm_config__authToken: 't',
      'npm_config_//registry.example/:_auth': 'a',
      DATABASE_URL: 'postgres://app:hunter2@db.internal:5432/app',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic abc',
      GIT_CONFIG_KEY_1: 'safe.directory',
      GIT_CONFIG_VALUE_1: '/repo',
    })
    assert.deepEqual(env, {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_KEY_1: 'safe.directory',
      GIT_CONFIG_VALUE_1: '/repo',
    })
  })

  it('keeps PWD, public keys and URLs without a password', () => {
    const env = envForContainedChildProcess({
      PWD: '/repo',
      OLDPWD: '/',
      GPG_KEY: 'ABCDEF12',
      SSH_PUBLIC_KEY: 'ssh-ed25519 AAAA',
      PIP_INDEX_URL: 'https://pypi.org/simple',
      DATABASE_URL: 'postgres://localhost:5432/app',
    })
    assert.equal(Object.keys(env).length, 6)
  })
})
