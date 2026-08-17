# `@nat/pi-subagent`

A lean Pi extension for bounded delegation to `explore`, `implement`, and
`audit` workers.

## Design

- The root model owns planning, architecture, synthesis, diff inspection,
  verification, and acceptance.
- One call runs one task or up to three independent read-only tasks in parallel.
- `implement` is rejected in parallel, enforcing one writer per working tree.
- Children receive a minimal system prompt, applicable `AGENTS.md` files, and
  only explicitly requested skills.
- Child extensions, implicit skills, prompt templates, themes, sessions, and
  discovered `SYSTEM.md` files are disabled.
- `PI_SUBAGENT_DEPTH` plus disabled child extensions prevents normal nested
  delegation.
- Nested model usage and cost are returned to Pi's session accounting.

## Install

Install the package with the repository:

```bash
pi install git:github.com:natanelia/pi-extensions
```

Then reload Pi:

```text
/reload
```

## Use

Ask the root model naturally, for example:

```text
Use the explore subagent to trace the authentication flow. Do not edit files.
```

The tool accepts one to three bounded tasks:

```json
{
  "tasks": [{
    "agent": "explore",
    "task": "Trace the authentication flow. Cite relevant files and lines.",
    "cwd": "src/auth"
  }]
}
```

Roles:

- `explore` — read-only investigation
- `implement` — bounded implementation; must run alone
- `audit` — independent read-only review, with shell checks available

Tasks may specify a narrow `cwd`, an exceptional built-in `model` override, and
up to two explicit skill paths. Parallel tasks must be independent and
read-only. Sequential work is another root tool call after synthesis.

Project agent definitions in the nearest trusted `.pi/agents/` directory and
personal definitions in `~/.pi/agent/agents/` can override the bundled role
files. Tool permissions remain clamped by role.

## Attribution

This extension was substantially redesigned from the Pi coding agent
subagent example at [`badlogic/pi-mono`](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent).
It is not an unmodified upstream release.
