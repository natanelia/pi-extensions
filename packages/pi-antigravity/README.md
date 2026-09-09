# pi-antigravity

> **Local fork** of [`pi-antigravity`](https://github.com/Rahularya01/pi-antigravity) 0.3.1,
> published here as `@nat/pi-antigravity`. See [Gemini Enterprise support](#gemini-enterprise-support)
> for what changed and why.

[![npm version](https://img.shields.io/npm/v/pi-antigravity?logo=npm)](https://www.npmjs.com/package/pi-antigravity)
[![license](https://img.shields.io/npm/l/pi-antigravity)](LICENSE)

**pi-antigravity** is a [Pi Coding Agent](https://pi.dev) provider that lets Pi talk directly to Google Antigravity / Cloud Code Assist models — Gemini, plus the Claude and GPT-OSS models Antigravity also advertises. Sign in with Google, pick a model, and go. Under the hood it handles OAuth login, native streaming, model routing, and quota diagnostics itself, so it never shells out to an external Antigravity CLI.

> [!CAUTION]
> **Using this extension puts your Google account at risk.** This is an unofficial integration that is not affiliated with, supported by, or endorsed by Google. Google may suspend or permanently ban the account you use with it. Use it only with an account and services you are authorized to access, and only if you accept the risk of losing that account. Review the source and requested OAuth permissions before signing in.

## Contents

- [Requirements](#requirements)
- [Gemini Enterprise support](#gemini-enterprise-support)
- [Install](#install)
- [Quick start](#quick-start)
- [Authentication and credential safety](#authentication-and-credential-safety)
- [Commands](#commands)
- [Models and routing](#models-and-routing)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Gemini Enterprise support

Upstream 0.3.1 sends every request to `cloudcode-pa.googleapis.com`. Accounts with a Gemini
Enterprise license bill Gemini generation against a different pool, which cloudcode-pa neither
reports nor draws from. The result is that `cloudcode-pa` returns HTTP 429 `QUOTA_EXHAUSTED`
for Flash while the enterprise pool sits untouched, and `/antigravity.usage` shows 0% for a
model the account can still run.

This fork routes Gemini traffic to the Business AI Code backend when the account is entitled:

```
POST https://businessaicode.googleapis.com/v1beta/projects/{project}/locations/global:streamGenerateContent?alt=sse
```

Differences from the cloudcode-pa contract, all verified against the live API:

- project and location live in the URL, not the body
- the model id goes in `aicode.experience`; `model` is the consumer branch of the same
  protobuf `oneof` and is rejected here
- `entitlement.userTier` is required
- the body is flat, with no `request` wrapper, and rejects unknown fields such as `sessionId`

Behaviour:

- Availability is probed once per project (30 minute cache) with `:fetchQuotaStatus`. A 200
  means generation will be accepted.
- Gemini models the backend serves go to the enterprise endpoint first, then fall back to
  cloudcode-pa. Claude and GPT-OSS are not on the enterprise pool and stay on cloudcode-pa.
- `/antigravity.usage` lists the enterprise pool first, since that is what Gemini requests
  actually consume.

`ANTIGRAVITY_PROJECT_ID` must be a real GCP project the license is attached to. Without it the
provider falls back to a synthesised UUID, which the enterprise backend rejects.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTIGRAVITY_DISABLE_ENTERPRISE` | unset | Set to `1` to force everything back onto cloudcode-pa. |
| `ANTIGRAVITY_USER_TIER` | `gcp-ge-plus-tier` | Value sent as `entitlement.userTier`. |
| `ANTIGRAVITY_ENTERPRISE_BASE_URL` | `https://businessaicode.googleapis.com` | Endpoint override. |
| `ANTIGRAVITY_ENTERPRISE_LOCATION` | `global` | Location path segment. |

## Requirements

- Pi Coding Agent and Pi AI version **0.80.0 or later**
- A Google account that can use the relevant Cloud Code Assist / Antigravity services
- A browser on the same machine as Pi, for the OAuth sign-in flow

## Install

Install from npm:

```bash
pi install npm:pi-antigravity
```

Or install the latest repository version:

```bash
pi install git:github.com/Rahularya01/pi-antigravity
```

Restart Pi (or run `/reload`) after installation. To update the npm package later, use `pi update npm:pi-antigravity`.

## Quick start

1. Start Pi and run `/login antigravity`.
2. Complete Google sign-in in your browser.
3. Select a model, for example:

   ```text
   /model antigravity/gemini-3.7-flash
   ```

4. Start working. If a request fails, run `/antigravity.doctor` for sanitized diagnostics.

## Authentication and credential safety

The provider uses the OAuth 2.0 Authorization Code flow with PKCE, so credentials are only ever exchanged with Google — never typed into Pi.

1. `/login antigravity` opens Google sign-in and starts a temporary callback listener at `http://localhost:51121/oauth-callback`.
2. After you approve access, Pi exchanges the callback code for tokens and stores the provider credentials in Pi's auth store (normally `~/.pi/agent/auth.json`).
3. Pi refreshes access tokens automatically when they expire — you shouldn't need to sign in again unless a token is revoked.

The callback listener binds only to a loopback host, so it isn't reachable from outside your machine. The auth file it writes to contains sensitive access and refresh tokens: **do not commit it, paste it into issues, or share its contents.**

Signing in requests these Google OAuth scopes:

| Scope                                | Why it's needed                                                           |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `aicode`                             | Access to the Cloud Code Assist / Antigravity model catalog and endpoints |
| `cloud-platform`                     | General Cloud Code Assist API access                                      |
| `userinfo.email`, `userinfo.profile` | Identify the signed-in Google account                                     |
| `cclog`                              | Cloud Code Assist logging/telemetry endpoints used by the API             |
| `experimentsandconfigs`              | Server-side experiment and config flags for the API                       |

Review these permissions before approving access. If your credentials expire or are revoked, just re-run `/login antigravity` to sign in again.

## Commands

| Command                         | Description                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/login antigravity`            | Sign in to Google and configure the provider.                                                    |
| `/model antigravity/<model-id>` | Choose a registered Antigravity model.                                                           |
| `/antigravity.usage`            | Show the server-reported shared quota groups and reset times.                                    |
| `/antigravity.models`           | List available runtime models, remaining shared-pool quota, and capabilities.                    |
| `/antigravity.models all`       | Include tab/chat models normally hidden from the model list.                                     |
| `/antigravity.doctor`           | Show sanitized provider diagnostics, including the endpoint, status, and resolved runtime model. |

Model availability, entitlement, quota groups, and resets are returned by the service and can differ by account. The quota percentage shown for a model can represent a shared pool, not a private per-model allowance.

## Models and routing

The static model IDs registered by this extension match the Antigravity CLI catalog (`agy models`). Use `/antigravity.models` to see live availability and quota for your account — the table below is a reference for what each public model ID maps to.

`agy models` advertises display entries across Gemini Flash (3.8, 3.7, 3.6, 3.5), Gemini Pro, Claude Sonnet/Opus Thinking, and GPT-OSS Medium. Pi collapses those into public model IDs, each showing only the thinking level(s) that model advertises.

### Why Claude and GPT-OSS appear

Antigravity / Cloud Code Assist exposes a multi-provider catalog. Depending on your account, its Google-authenticated API can advertise Google Gemini models alongside Claude models served through Anthropic Vertex and GPT-OSS served through OpenAI Vertex. This extension intentionally exposes those advertised Claude and GPT-OSS models through the single `antigravity` provider; they are not separate Pi providers and do not use a separate Anthropic or OpenAI login.

The backend's display labels do not always match its runtime IDs. For example, `gemini-3.5-flash-extra-low`, `gemini-3.5-flash-low`, and `gemini-3-flash-agent` can be displayed as Gemini 3.5 Flash Low, Medium, and High. Gemini 3.8 Flash and Gemini 3.7 Flash use single tiered runtimes (`gemini-3.8-flash-tiered`, `gemini-3.7-flash-tiered`) and receive Low, Medium, or High through `generationConfig.thinkingConfig`; Gemini 3.6 Flash still uses separate effort-specific runtime IDs.

| Public model ID     | Input       | Thinking levels shown | Max output tokens | Request routing                                                                                  |
| ------------------- | ----------- | --------------------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `gemini-3.8-flash`  | Text, image | Low, Medium, High     | 65,536            | `gemini-3.8-flash-tiered` + `thinkingLevel` Low/Medium/High                                      |
| `gemini-3.7-flash`  | Text, image | Low, Medium, High     | 65,536            | `gemini-3.7-flash-tiered` + `thinkingLevel` Low/Medium/High                                      |
| `gemini-3.6-flash`  | Text, image | Low, Medium, High     | 65,536            | low → `gemini-3.6-flash-low`; medium → `gemini-3.6-flash-medium`; high → `gemini-3.6-flash-high` |
| `gemini-3.5-flash`  | Text, image | Low, Medium, High     | 65,536            | low → `gemini-3.5-flash-low`; medium → `gemini-3.5-flash-low`; high → `gemini-3-flash-agent`     |
| `gemini-3.1-pro`    | Text, image | Low, High             | 65,535            | low → `gemini-3.1-pro-low`; high → `gemini-pro-agent`                                            |
| `claude-sonnet-4-6` | Text, image | High                  | 64,000            | high → `claude-sonnet-4-6`                                                                       |
| `claude-opus-4-6`   | Text, image | High                  | 64,000            | high → `claude-opus-4-6-thinking`                                                                |
| `gpt-oss-120b`      | Text        | Medium                | 32,768            | medium → `gpt-oss-120b-medium`                                                                   |

To limit which models Pi cycles through, enable specific entries in `~/.pi/agent/settings.json`:

```json
{
  "models": {
    "antigravity/gemini-3.8-flash": { "enabled": true },
    "antigravity/gemini-3.7-flash": { "enabled": true },
    "antigravity/gemini-3.6-flash": { "enabled": true },
    "antigravity/gemini-3.5-flash": { "enabled": true },
    "antigravity/gemini-3.1-pro": { "enabled": true },
    "antigravity/claude-sonnet-4-6": { "enabled": true }
  }
}
```

## Configuration

All primary environment variables start with `ANTIGRAVITY_`. The legacy `NOAGY_` prefix is also accepted for compatibility.

| Variable                    | Purpose                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ANTIGRAVITY_BASE_URL`      | Override the API base URL. It must be HTTPS, contain no URL credentials, and target an allowed Google APIs host. |
| `ANTIGRAVITY_PROJECT_ID`    | Use a specific Cloud Code Assist project ID instead of discovery or the stable account fallback.                 |
| `ANTIGRAVITY_CALLBACK_HOST` | Bind OAuth callback to `127.0.0.1`, `::1`, or `localhost` only. Defaults to `127.0.0.1`.                         |
| `ANTIGRAVITY_USER_AGENT`    | Override the request user-agent.                                                                                 |
| `ANTIGRAVITY_RUNTIME_MODEL` | Pin requests to a runtime model ID, bypassing normal static routing.                                             |
| `ANTIGRAVITY_CLIENT_ID`     | Use a custom Google OAuth client ID.                                                                             |
| `ANTIGRAVITY_CLIENT_SECRET` | Use a custom Google OAuth client secret. Keep it out of source control and shell history.                        |

By default, the provider tries `https://cloudcode-pa.googleapis.com` and then its Google sandbox fallback if necessary. Prefer the built-in OAuth client unless you have a reason to use your own credentials.

## Troubleshooting

- **No credentials / 401 / 403:** Run `/login antigravity` again, then check `/antigravity.doctor`.
- **OAuth callback will not start:** Ensure port `51121` is free and `ANTIGRAVITY_CALLBACK_HOST` is a permitted loopback address.
- **Model is unavailable:** Run `/antigravity.models`; availability is account- and service-dependent.
- **Claude/GPT tool-call schema error:** Upgrade to the latest package release. The provider adapts Pi's JSON Schema tool definitions for the Cloud Code Assist custom-tool bridge.
- **Quota or rate limit:** Run `/antigravity.usage`. A `429` response usually indicates quota or rate limiting; changing models may still draw from the same shared pool.
- **Need a safe diagnostic:** `/antigravity.doctor` redacts recognized secrets from its error output. Still review output before sharing it publicly.

## Development

```bash
npm install
npm run check
```

The package declares its Pi extension in `package.json` under `pi.extensions`. See the [Pi package documentation](https://pi.dev/docs/latest/packages) for package installation, manifest, and gallery conventions.

## License

[MIT](LICENSE)
