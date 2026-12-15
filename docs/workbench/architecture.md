# ADR 1 · Corporate lifecycle workbench

Accepted on 2026-12-13. Both working trees were initially clean. No upstream API change was necessary.

| Repository | Reviewed baseline | Actual checkout inspected | Relevant newer work |
| --- | --- | --- | --- |
| [model-lifecycle](https://github.com/bswrundquist/model-lifecycle) | `25853ccb4bd137042a57d7c60b70686c4f7cdec2` | [72ff0d83cc28a480eebc699def2506b2ff9e3be1](https://github.com/bswrundquist/model-lifecycle/commit/72ff0d83cc28a480eebc699def2506b2ff9e3be1) | Monitoring research and an opt-in forest recipe. |
| [vertex-ai-pipelines](https://github.com/bswrundquist/vertex-ai-pipelines) | `03dfc2b2292e479067d8d080c4bca85960ad0c35` | [76f37e5fb6725a35c55026b2843d281ff7ea704d](https://github.com/bswrundquist/vertex-ai-pipelines/commit/76f37e5fb6725a35c55026b2843d281ff7ea704d) | Shared binary forest factory and fit image. |

## Gaps and choices

| Finding at the starting revision | Decision |
| --- | --- |
| The Vite API trusts loopback and the classic workspace uses a shared SQLite history. | Keep the classic reader, monitoring, source catalog and demo. Use a new React entry with a standalone authenticated Node server and an independent worker. Only the workbench routes are mounted in the corporate process. |
| The historical worksheet SQL and local revisions cannot coordinate cloud decisions. | Use one Firestore authority plus a transactionally written outbox. Project the complete permitted lifecycle history to a central BigQuery dataset. Provide SQLite behind the same store contract locally. |
| The previous stage map assumes three environments and hospitalization horizons. | Model definitions, profiles, publications, integrations and model/environment bindings have independent revisions. The profile ID identifies a logical environment. A profile's destinations define the permitted paths. Multiple bindings share a profile. |
| Git discovery identifies possible pipeline names. The legacy validator accepts a binary challenger. | Keep the existing validator for legacy graphs. A versioned adapter uses the pinned Healthpipe compiler, five-role assignments, native study, fitted predictor and machine-readable archive. No repository Python runs inside the Node process. |
| Prior promotion code copied source snapshots and membership and could substitute a baseline. | Resolve each destination's preapproved publication. Both the classic data resolver and the workbench refuse absent pins or a missing recipe. The corporate promotion carries a pinned recipe and an immutable chain of selected revisions. Each destination fits again. |

## Resolution and execution

[Typed configuration](../../server/workbench/config.ts) merges platform defaults → shared profile settings → binding overrides → permitted run overrides, field by field. Unknown keys and unauthorized overrides fail validation. Import preview resolves references and enumerates affected models before a revision-checked transaction. Task, target and horizon changes require a new logical model. Profiles can be updated without rewriting previous runs. Published data, policy, evaluated evidence and approvals are pinned separately.

[Preflight](../../server/workbench/preflight.ts) resolves input registration, source commit, compiled graph, SHA-256, task limits, identities, regions, output and catalog locations, billing project and labels. It freezes both the request and its effective configuration with origins. The coordinator reserves capacity by execution project and region before submission. Cost labels have no effect on quota. IAM boundaries use distinct private buckets and identities by environment, with explicit cross-project grants. See the [deployment guide](../../infra/workbench/README.md).

[Runtime guidance](../../server/workbench/runtimeHistory.ts) examines up to 100 scoped records and uses the latest 12 successful, verified matches. The input and split, native configuration, compiled template, source and execution settings must match. Job time includes preparation and rendering and excludes waiting for a regional slot. When the median exceeds 80% of the worker deadline, the review can suggest 150% of that median rounded up to a second, capped at 24 hours. Changing the deadline takes an explicit edit and a new review. The trial budget stays fixed. The execution export preserves the recommendation, source run IDs, measured times and median when available.

A stable external job ID and a fingerprint of its template, parameters, labels and output root let a restarted worker reconcile an ambiguous [Vertex creation](https://cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.pipelineJobs/create). Training graphs disable [task caching](https://cloud.google.com/vertex-ai/docs/pipelines/configure-caching). Success requires the expected model-producing task and training evidence. Renderer state remains separate. The worker verifies pinned objects locally before loading the fitted runtime. Credentials and row-level predictions stay outside catalog documents. The card route reauthorizes the registered pin, enforces size, generation and digest, and serves a sanitized static view with [iframe sandboxing](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox). It uses no persisted [signed URLs](https://cloud.google.com/storage/docs/access-control/signed-urls).

## Authority and evidence

The Mac dashboard only serves the UI and a narrow authenticated proxy. It never loads model bytes for scoring or opens patient files. The optional [synthetic monthly report](../../infra/workbench/monthly/README.md) is an aggregate read. It has a separate server registration and revision. The API enforces its binding, evaluator, storage project and GCS bucket, then verifies the publisher generation and digest. A report cannot be chosen as a training dataset. Publication and export audits use the same outbox as other actions.

The [store](../../server/catalog/store.ts) decides command idempotency, current champion revisions, review consumption and issuance. No external API side effects run inside a retried decision transaction. Per-entity revisions and immutable event IDs connect operational records to the queryable [canonical catalog](../catalog.md). A conflict is quarantined. A delayed revision cannot win through later arrival. Operators can reconcile pending projections after a crash. Review and promotion always read the authoritative record.

For each approved observation cohort, compare separately with the actual incumbent, prior comparable candidate and emitted pipeline comparators. Score a frozen incumbent again on a changed approved cohort only with compatible evidence and runtime pins. A first champion must meet absolute data, quality and report requirements. Decisions use unrounded values. Changed policy, incumbent or report context requires reconciliation and a fresh applicable review. Updating defaults or failing a separate later promotion leaves a pinned source selection intact.

The final artifact is an immutable, online-verifiable handoff. Current eligibility and historical issuance are separate. The corporate service has no endpoint deployment, inference scheduling or traffic controls. See [operator instructions](operations.md) and [acceptance evidence](acceptance.md).
