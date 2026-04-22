# Changelog

## 0.1.2

- Added `openclaw tablestore-mem doctor` for CLI diagnosis of plugin connectivity and memory-store state.
- Doctor now checks resolved connection info, ensures the memory store exists, fetches memory-store metadata, and lists a sample of memories for the selected scope.
- Updated README for the new CLI diagnostic workflow.

## 0.1.1

- Switched automatic memory retrieval from visible prompt injection to hidden system-context injection.
- Removed `message:preprocessed` compatibility baggage and cleaned up plugin behavior.
- Search now relies directly on `SearchMemories` results and no longer performs `ListMemories` fallback or client-side tenant re-filtering.
- Defaulted `SearchMemories.enableRerank` to `true`.
- Defaulted `AddMemories.sync` to `false`.
- Simplified required configuration to access key pair only when auto-managed instance flow is used.
- Added automatic TableStore instance provisioning in `cn-hangzhou` when `otsInstanceName` is omitted.
- Added automatic public network enablement for auto-created instances before first use.
- Persisted auto-created instance metadata to local OpenClaw state and reused it across hooks and CLI.
- Updated README and packaging metadata for publish-ready `@tablestore/openclaw-tablestore-memory`.
