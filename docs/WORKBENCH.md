# OpenMaus workbench

Open `/workbench` to follow external agents and keep unresolved engineering issues visible across turns. The upper monitor shows source connection health, bots and retained tool events. The issue ledger records what remains unresolved, the evidence supporting it and the next useful check.

## Start a dedicated instance

From the repository root, install dependencies and build the client:

```bash
npm ci
npm ci --prefix client
npm run build
```

Create a local `.env` using the relevant entries in `.env.example`:

```dotenv
DASHBOARD_HOST=127.0.0.1
DASHBOARD_PORT=4820
DASHBOARD_DATA_DIR=/absolute/path/to/ccam-workbench-data
OPENMAUS_URL=http://127.0.0.1:8819
OPENMAUS_SOURCE_ID=openmaus
OPENMAUS_ENVIRONMENT=mac-mini
OPENMAUS_DATA_DIR=/absolute/path/to/.openmausbot-maus
OPENMAUS_INCLUDE_NATIVE=1
WORKBENCH_ANALYSIS_BASE_URL=http://127.0.0.1:3425/v1
WORKBENCH_ANALYSIS_MODEL=your-configured-model
WORKBENCH_REVIEW_INTERVAL_MS=300000
```

Then run `npm run start:workbench`. This entry redirects `/` to `/workbench`, observes OpenMaus through GET/SSE and optional retained logs, and writes its own database. It does not install native agent hooks, publish itself as a hook target, import unrelated CLI homes or start provider configuration watchers. The original `npm start` entry retains its existing behavior and can also use the workbench when `OPENMAUS_URL` is configured.

Open `/kanban` to group the connected OpenMaus agents or sessions by their reported execution state. Selecting a card opens its workbench timeline; no native hook setup is required. In the standard dashboard without a configured OpenMaus source, the native Kanban board and its onboarding remain available.

The dedicated deployment always uses the OpenMaus navigation, even when a source is disconnected or unconfigured. `/sessions` searches and filters retained source threads, `/activity` focuses the execution timeline, `/issues` focuses the issue ledger and reviews, and `/settings` shows source coverage and analysis-model status. These views share the workbench API and five-second refresh cycle. Connection/model configuration stays on the server; the settings view is not a native hook installer. Native-only links such as `/analytics`, `/workflows`, `/cc-config` and `/run` return to the workbench in this deployment. The normal dashboard entry retains its native pages.

`OPENMAUS_TOKEN` supplies source authentication when required. `WORKBENCH_ANALYSIS_API_KEY` supplies model authentication when required; a local gateway may accept an empty key. Keep either value out of git. Existing `DASHBOARD_TOKEN`, `DASHBOARD_TOKEN_FILE` and `DASHBOARD_ALLOWED_HOSTS` apply to this instance too. The loopback bind remains the default.

## Read the monitor

- Bot and thread states come from OpenMaus lifecycle events and snapshots. Semantic analysis does not change whether a run is working, waiting or complete.
- Select a bot and thread, then expand an event to inspect its input, output and source record. Evidence links use the dashboard's stable event IDs.
- The overview and thread timeline focus on work evidence, not token-level fragments, native diagnostic records or provider bookkeeping. Collection does not duplicate streaming text deltas, non-tool incremental updates or provider bookkeeping into SQLite; the original source journals are untouched. The full previously retained archive remains available through the thread-events API without `view=work`.
- Pause refresh while reading. This pauses the view; collection continues in the background.
- A connection marked healthy says the source is reachable. It does not mean every historical event is available.

OpenMaus may shorten tool output before exposing it. Such entries remain marked as previews or truncated evidence. Optional local log ingestion can add retained source records, but cannot reconstruct logs the source has already removed. When SSE cannot resume its cursor, the observer reconciles available history and records a visible gap. Historical replay never replaces the current live execution state.

## Keep an issue open until verification

Create an issue directly from an event, or create one manually and attach evidence. Each issue has a source, project and environment scope. Evidence must exist and match that scope. A turn finishing or a successful command does not close the issue.

The issue states are `open`, `investigating`, `validating` and `resolved`. Editing an issue preserves its history and evidence. Resolving it requires a written verification note; reopening preserves the prior resolution in history. Concurrent edits return a conflict instead of overwriting a newer version.

For a TF receive-delay investigation, the ledger can retain the first stale-TF observation, add a later publish/receive timing sample and propose checking transport settings. A model suggestion remains a hypothesis until measurements support it. The dashboard cannot infer a DDS root cause from a timeout alone.

## Review new evidence

The review button analyzes one bounded incremental batch. Scheduled review defaults to every five minutes when both source and model are configured. Set `WORKBENCH_REVIEW_INTERVAL_MS=0` for manual review only; positive intervals have a minimum of 10,000 ms. `WORKBENCH_ANALYSIS_TIMEOUT_MS` defaults to 60,000 ms and is bounded to 1,000–120,000 ms.

Each batch consumes at most 100 work events and four project/environment scopes. Streaming fragments and diagnostic bookkeeping are not submitted for review. Each model request is bounded to 48,000 input characters, including existing issue context. The review watermark records the last committed work event. `pendingMore` means more work evidence remains; one successful review does not imply that the entire history was examined. No new work events means no model call. Without a model configuration, the UI reports that semantic review is unconfigured and keeps the watermark unchanged.

The analyzer receives evidence as untrusted data. It proposes issue updates and investigation hints, with references to real input events. Unknown references, mismatched scopes, invalid responses and conflicting manual edits reject the batch. Issue updates and the watermark commit together. Failed or interrupted review can be retried; it never resolves issues or sends instructions to source agents.

## Operation and recovery

The source reconnects with its saved SSE cursor; message and file checkpoints survive restart. Backfill is bounded per synchronization pass and continues on later passes. Source failures are visible in the monitor and do not stop collection from becoming available again after recovery.

Keep the configured data directory between deployments. It contains the event history, issue ledger, evidence snapshots and review progress. Back up SQLite using an online SQLite backup or after stopping this instance; do not copy only a live `.db` file while ignoring its WAL. Upstream session tables and workbench tables have independent lifecycles.

The API contract is in [API Reference](API.md#openmaus-workbench), schema details in [Database Schema](DATABASE.md#workbench-tables), and environment variables in the complete README guides. Swagger includes the Workbench tag at `/api/docs`.
