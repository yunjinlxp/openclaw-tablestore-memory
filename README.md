# tablestore-mem

`tablestore-mem` is an OpenClaw memory plugin backed by Alibaba Cloud TableStore memory APIs via `tablestore@5.6.4`.

It provides:

- Automatic retrieval before each turn through `before_prompt_build` with hidden system-context injection
- Automatic writeback after each successful run through `agent_end`
- Slash commands:
  - `/tablestore-mem-search`
  - `/tablestore-mem-add`
- CLI commands:
  - `openclaw tablestore-mem search`
  - `openclaw tablestore-mem add`
  - `openclaw tablestore-mem doctor`

## Features

- Native OpenClaw memory slot plugin
- Minimal required configuration
- Automatic Beijing instance provisioning and reuse when instance config is omitted
- Automatic memory store creation
- Hermes-style scope mapping adapted for OpenClaw
- Cross-agent and cross-run retrieval under the same tenant
- CLI for direct add/search verification
- CLI doctor command for diagnosing connection, memory store, and scoped memory listing

## Requirements

- Node.js `>=20`
- OpenClaw `>=2026.3.23`
- Valid TableStore access key pair

## Installation

Install from a local directory:

```bash
cd /root/openclaw/tablestore-mem
npm install
openclaw plugins install /root/openclaw/tablestore-mem
openclaw plugins enable tablestore-mem
```

After publish, install from npm:

```bash
npm install -g @tablestore/openclaw-tablestore-memory
```

Or use it as a package source for your OpenClaw plugin deployment workflow.

## Required Configuration

Only these two fields are required:

```json
{
  "accessKeyId": "<your-ak>",
  "accessKeySecret": "<your-sk>"
}
```

Example OpenClaw config:

```json
{
  "plugins": {
    "slots": {
      "memory": "tablestore-mem"
    },
    "entries": {
      "tablestore-mem": {
        "enabled": true,
        "config": {
          "accessKeyId": "<your-ak>",
          "accessKeySecret": "<your-sk>"
        }
      }
    }
  }
}
```

## Optional Configuration

These fields are optional:

- `otsInstanceName`: optional instance name override; if unset, the plugin auto-creates one managed instance in `cn-beijing` and reuses it later
- `endpoint`: optional endpoint override; if unset, the plugin derives `https://<instance>.cn-beijing.ots.aliyuncs.com`
- `appId`: optional override, defaults to `openclaw`
- `tenantId`: optional override, otherwise derived from session user identity
- `memoryStoreName`: defaults to `openclaw_mem`
- `autoCreateMemoryStore`: defaults to `true`
- `writebackEnabled`: defaults to `true`
- `includeScores`: defaults to `true`
- `searchTopK`: defaults to `5`
- `minQueryLength`: defaults to `6`
- `enableRerank`: defaults to `true`

If `openclaw_mem` does not exist, the plugin creates it automatically on first use.

If both `otsInstanceName` and `endpoint` are omitted, the plugin:

- creates a TableStore VCU instance in `cn-beijing` on first use
- enables public network access for the created instance before using it
- persists the created `instanceName` and derived endpoint under the local OpenClaw home
- reuses that same instance on later runs

Connection resolution priority:

1. If `otsInstanceName` is configured, use it.
2. If `endpoint` is also configured, use that endpoint.
3. If `endpoint` is omitted but `otsInstanceName` is configured, derive `https://<otsInstanceName>.cn-beijing.ots.aliyuncs.com`.
4. If `otsInstanceName` is omitted, read the persisted auto-created instance from `$OPENCLAW_HOME/plugins/tablestore-mem/instance.json`.
5. If no persisted instance exists, create one in `cn-beijing`, enable public network access, persist it, and use it.

When `OPENCLAW_HOME` is not set, OpenClaw home defaults to `~/.openclaw`, so the auto-created instance state is stored at:

```text
~/.openclaw/plugins/tablestore-mem/instance.json
```

Environment variable overrides:

- `TABLESTORE_MEMORY_APP_ID`
- `TABLESTORE_MEMORY_TENANT_ID`

## Scope Design

The plugin follows the Hermes-style scope design, adapted for OpenClaw.

### appId

- Source: user config first
  - `TABLESTORE_MEMORY_APP_ID`
  - plugin config `appId` or `app_id`
- Default: `openclaw`

### tenantId

- Source priority:
  1. current OpenClaw session `user_id`, `userId`, or OpenAI-compatible `user`
  2. `TABLESTORE_MEMORY_TENANT_ID`
  3. plugin config `tenantId` or `tenant_id`
- Default: `__default__`

### agentId

- Source: OpenClaw runtime context
  - `agent_identity`
  - `agentIdentity`
  - `agentId`
  - derived from `sessionKey` if needed
- Default: `openclaw`

### runId

- Source priority:
  1. `gateway_session_key` or `gatewaySessionKey`
  2. `session_title` or `sessionTitle`
  3. current `sessionId`
- Default: `__default__`

### Read vs Write Scope

Writes preserve runtime identity:

```json
{
  "appId": "openclaw",
  "tenantId": "<current-user>",
  "agentId": "<runtime-agent>",
  "runId": "<runtime-session-identity>"
}
```

Reads intentionally search across all agents and runs under the same tenant:

```json
{
  "appId": "openclaw",
  "tenantId": "<current-user>",
  "agentId": "*",
  "runId": "*"
}
```

This allows a memory written by one OpenClaw agent to be recalled by another agent under the same user scope.

## CLI Usage

Add one memory:

```bash
openclaw tablestore-mem add "Alice likes jasmine tea" --uid alice
```

Search memory:

```bash
openclaw tablestore-mem search "what does Alice like" --uid alice
```

Show help:

```bash
openclaw tablestore-mem --help
openclaw tablestore-mem add --help
openclaw tablestore-mem doctor --help
openclaw tablestore-mem search --help
```

Without `--uid`, the CLI uses the default/global tenant scope and is mainly useful for maintenance or debugging.

The CLI uses the same connection resolution and `instance.json` reuse flow as the automatic OpenClaw hooks.

Doctor:

```bash
openclaw tablestore-mem doctor --uid alice
```

Doctor checks:

- resolved endpoint and `otsInstanceName`
- memory store existence and metadata through `GetMemoryStore`
- scoped memory listing through `ListMemories`
- a small sample of returned memories for quick inspection

Doctor returns structured JSON so users can share the output for troubleshooting.

## Slash Commands

Inside an OpenClaw session:

```text
/tablestore-mem-add Alice likes jasmine tea
/tablestore-mem-search jasmine tea
```

Slash command search intentionally returns visible text because it is an explicit user command. Automatic retrieval uses hidden system context and is not printed into the visible session transcript.

## Runtime Behavior

Before prompt build:

- extracts the latest user prompt
- ensures the TableStore instance is resolved or auto-created
- ensures the memory store exists, creating `openclaw_mem` by default when missing
- searches TableStore memory using tenant-wide read scope
- calls `SearchMemories` with `enableRerank=true` by default
- injects matched memories into hidden system context
- does not print retrieved memories into the visible session transcript
- logs retrieval count and scope at debug level

After agent end:

- ensures the TableStore instance is resolved or auto-created
- ensures the memory store exists, creating `openclaw_mem` by default when missing
- collects user/assistant messages from the completed turn
- writes them into TableStore using runtime write scope
- calls `AddMemories` with `sync=false` by default

The plugin does not call `ListMemories` as a fallback. Search results are exactly the results returned by `SearchMemories`; server-side scope filtering is trusted.

## Verification

Plugin inspection:

```bash
openclaw plugins inspect tablestore-mem
```

Expected shape:

- Typed hooks: `before_prompt_build`, `agent_end`
- Commands: `tablestore-mem-search`, `tablestore-mem-add`
- CLI doctor: `tablestore-mem doctor`
- CLI commands: `tablestore-mem`

Syntax check:

```bash
npm run check
```

Package dry run:

```bash
npm run pack:check
```

## Publishing

Pre-publish checklist:

1. Update `version` in `package.json`
2. Run `npm install`
3. Run `npm run check`
4. Run `npm run pack:check`
5. Verify `openclaw plugins inspect tablestore-mem`
6. Verify one real `add` and one real `search`

Publish:

```bash
npm publish
```

The package is configured for public publish under:

```text
@tablestore/openclaw-tablestore-memory
```

Note:

- npm package names cannot use `tablestore/openclaw-tablestore-memory` directly
- the valid npm scoped package name is `@tablestore/openclaw-tablestore-memory`

## Notes

- The plugin uses the TableStore Node SDK directly.
- It does not depend on `message:preprocessed`.
- It does not register model-callable memory tools.
- Retrieval uses `SearchMemories` results directly and does not perform `ListMemories` fallback.
