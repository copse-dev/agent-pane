---
title: Connect a model
description: Add a cloud API key, import one from your environment, or point Copse at a local server.
---

# Connect a model

Copse has no account and no hosted backend. The desktop app talks directly to
the provider you choose. Read [Privacy and data flow](../privacy-data-flow.md)
and [Provider data policies](../provider-data-policies.md) before sending a
real repository to a hosted model.

## Choose a connection

Open **Settings** and select **General**. Find **Models & agents**.

1. **Add a key.** Choose **+ Add**, then **Add key** beside **API key**.
   Copse normally encrypts the key using a data key kept in the operating
   system's keyring.
2. **Import available keys.** In first-run setup, choose **Scan environment**
   to preview the keys Copse finds and choose which ones to import. In
   Settings, **Re-scan** also imports new API keys from your environment and
   shell startup files. It imports them immediately and leaves saved keys
   alone. To add just one key, use **Add key** instead.
3. **Connect a local server.** Running servers can appear automatically.
   To enter a URL, choose **+ Add**, then **Connect** beside **Model server
   on this machine**. Traffic stays on this computer only if the endpoint is
   local.

**You should see** the model picker list at least one model, and a first prompt
should stream a reply (or a clear provider error).

## If no keyring is available

Copse refuses to persist the key. Prefer installing and unlocking a system
keyring or supply the provider key through its environment variable.

For an exceptional Linux/headless setup, start Copse with
`COPSE_ALLOW_PLAINTEXT_SECRETS=1`. Copse will then ask for separate consent on
each save before writing **base64 plaintext**. Base64 is recoverable by anyone
who can read `~/.copse/user-data/settings.json`; the environment variable does
not bypass the confirmation.

Environment-only provider keys are never written to settings.

## Attribution Copse always sends

Every provider request includes `HTTP-Referer: https://copse.dev/` and
`X-Title: Copse`. Those name the app, not you. They are the same on every
install.

OpenRouter traffic defaults to zero-data-retention, non-training upstreams.
Direct OpenAI requests send `store: false`. You can relax the OpenRouter ZDR
toggle in Settings; training stays excluded unless you change that too.

Optional on-device PII redaction (Settings, off by default) can redact the text
you typed before it leaves the machine. It does not cover repository files or
tool output.

If the picker is empty or the key will not save, see
[Troubleshooting](troubleshooting.md#provider-and-key-problems).
