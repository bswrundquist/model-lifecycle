# Using the model workbench

Open [the local workbench](http://127.0.0.1:4380/workbench/) after starting the application. The corporate server also serves this entry at its root. The navigation rail lists the current identity and its model and environment grants. **Environment filter** narrows the portfolio. After selecting a model, **Environment** sets the scope of the model view. Review the destination again on the training form.

## Find data and model records

- [Data](http://127.0.0.1:4380/#/workbench/data) lists approved dataset registrations. Select one to inspect its version, target, features and fingerprint. **Train with this dataset** fills in the model, destination and dataset. Review the five Healthpipe roles or three legacy roles before starting. **Saved splits** and **Evaluation versions** use the evidence frozen with actual run requests, including earlier dataset revisions.
- [Source Data](http://127.0.0.1:4380/#/workbench/source) lists the visible publisher snapshots. **Inspect source** checks the pinned Healthpipe publication and table manifest in Cloud Run with the destination evaluator. The page shows the source schema, coverage, ordered object generations and assignment reference. Inspecting the manifests leaves the Parquet and assignment bytes untouched. Preflight checks those files before training. Legacy producers expose evidence on the run. The desktop path `/source-data/` opens this catalog.
- [Model families](http://127.0.0.1:4380/#/workbench/family) sits beside Portfolio. Search by family, model or owner. **View family** compares the members and their champions. The environment filter stays in effect. A model’s overview links directly to its family.
- [Models](http://127.0.0.1:4380/#/workbench/models) shows fitted versions, champions, model verification and decision history. Select a run to inspect performance, artifacts, cards, approvals and lineage. **Portfolio** manages the logical model definitions.
- Use **Runs & comparisons** for training history and experiments, **Promotions & approvals** for destination retraining and handoffs, **Pipeline connections** for source and template versions, and **Resources & settings** for model settings and catalog history.

Use **Find** or **⌘ K** on Mac (**Ctrl K** on other keyboards) to locate a model, run, dataset, pipeline or page. Search is limited to the records available to this session. Use the copy button in the header to reopen the same view after authenticating.

The [live portfolio](../tests/workbench/evidence/quality-portfolio.png) shows the three synthetic Dev models. Inspect the [challenger comparison](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-60ceb263-a91c-4eb7-a663-887ee7032951) to see a tie with the accepted champion. Choose **Open model card** for the [isolated notebook preview](../tests/workbench/evidence/quality-card.png). A pipeline card describes the producer's own evaluation and terminology. **Performance comparison** records the workbench rule and actual incumbent. An issued handoff records a decision only. This application never starts serving the model.

### Inspect a monthly delivery

Open [Monthly feeds in Source Data](http://127.0.0.1:4380/#/workbench/source?model=admission&environment=dev&id=encounters&filter=monthly&month=2026-11&feed=encounters) in the Dev installation. Select a feed and a month, use the arrows, or select a bar. Open a feed file for its GCS object generation, recorded size and SHA-256. **Report provenance** includes the download for all months. The title bar link preserves both selections.

This [synthetic monitoring report](../infra/workbench/monthly/README.md) is independent of the training data. **Published snapshots** lists the inputs you can actually use for training. The dashboard never falls back to local files. **Monthly feeds** is visible only in scopes that have a report. When a read fails, **Retry report** only rechecks the report.

## Onboard a model

1. In a fresh local workspace use **Load synthetic workspace** to create the example publications. For an existing deployment, use **Import configuration** to load the approved profiles, dataset manifests, bindings and integrations. The preview lists changed fields, affected models and unresolved references. Existing IDs need their current revision. New records start at revision 0.
2. **Register model** records a stable model ID, owner, task, target and optional horizon. Reuse another model’s bindings only when the same published inputs are approved for the new model. This creates independent metadata references. No data is transferred.
3. **Pipeline connections → Connect pipeline** accepts an HTTPS Git repository, an optional ref and a registered secret reference, or an immutable template with source and image pins. Discovery identifies possible entries. Preflight checks the selected entry against a concrete runtime, profile, task, split and publication.
4. Under **Resources & settings**, inspect the active profile, storage owners, evaluator and submitter. **Configure binding** pairs a compatible dataset and pipeline, and allows runtime overrides. Leave an optional field blank to inherit its profile value. **Quality and approvals** sets the metric direction, absolute quality and improvement thresholds, optional guardrails and approval gates. **Preview changes** shows affected models and the exact changes before **Apply changes**. The JSON editor supports advanced fields.
5. Start **New run**, select an approved dataset and compatible pipeline, adjust permitted settings and choose **Review training**. A preflight reserves a request identity. **Stop waiting** returns to the editable form with your settings intact. Training begins only after submission and any required pretraining review.

Expand **How this timing was calculated** for the earlier matching runs. A suggested deadline is optional. Selecting it takes you back to the form to review the change. The pipeline’s trial budget stays unchanged. The original reviewed settings and observations are available under **Execution → Preflight at submission** on a launched run.

## Inspect a result

**Runs & comparisons** supports searches by model, run, actor and operation. A result distinguishes the incumbent at the time of the decision, the previous comparable run and the producer’s own comparator. A minimized metric reverses the raw difference for improvement. The candidate interval, when available, describes that fitted candidate. The improvement gate uses the recorded unrounded values.

A run links to its frozen configuration and includes the confirmed execution timeline, fitted model, trial evidence, split roles and artifact inventory when available. Use the copy icon beside a shortened ID for its full value. Clipboard denial opens a manual selection dialog. **Copy page link** retains the scope and run, and excludes query credentials. The recipient must have access to that scope.

**Open model card** checks the registered object before displaying a static, sandboxed report. **Download** retrieves the original authorized HTML. A missing or changed card can be checked again after restoring access. **Render card again** creates a new report from the pinned notebook. It can trigger a new decision or review while preserving the initial receipt.

The notebook contains the producer’s own language, metrics and baseline. The example card describes a decision rule at a threshold. Use the app’s **Performance comparison** to see the registered champion and gate. A handoff records approval for transfer. Model serving is outside this workbench.

## Choose an operating threshold

Use **Compare thresholds** on the champion's [model overview](http://127.0.0.1:4380/#/workbench/overview?model=admission&environment=dev) or in a completed binary run. The [interactive comparison](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-9f8f66fb-1054-496f-9a74-ef0d0b44058d&filter=thresholds) checks the pinned files in GCP. The row and patient counts describe the separate threshold split. The test results on the run stay frozen.

1. Try a specific probability, or choose an objective. For example, select **Maximize recall with an alert limit**, enter `0.18` for 18%, and calculate the rule. Review the alert count, missed positives, false alerts and precision together. A blank or undefined precision after zero alerts cannot support a precision target.
2. If costs drive the choice, select **Minimize error cost**. Enter a weight for a false alert and a weight for a miss. The **Cost / row** column uses the same two values for every option. **Verified metrics and development results** exports both the original measurements and comparable costs.
3. Choose **Use rule in new run**. Review the data, trials, resources and exact policy. A fixed threshold keeps that number. An automatic rule keeps the objective and fits its cutoff again using the destination data. Submission starts another training job.

For a multiclass run, **Compare confidence cutoffs** shows how many decisions would require review and the accuracy on accepted cases. Regression has no probability cutoff. To compare completed binary runs on identical test rows, open the [frozen decision table](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-6a08042a-c7a7-40df-8d3c-4da753ba7814). It shows each run at its own selected cutoff. See [worked examples and screenshots](workbench/readiness.md#what-the-scores-mean).

## Promote and recover

- Open **Compare environments** for [side-by-side resources](../tests/workbench/evidence/ready-environments.png). Matching limits means the CPU, memory, trial count, deadline, shared job limit and retry settings agree. Each destination still has its own data and access permissions.
- **Retrain in …** starts with a pinned accepted recipe. Verify destination inputs, account, project, limits, output locations and required gates. The destination pipeline fits and selects its own winner. Follow the existing destination link before starting a repeat fit. The [Production result](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=prod&id=run-c8489845-5655-4e10-9964-0f439a56a70b) shows the issued synthetic example.
- **Refresh job** or **Recover submission** observes the same job. **Retry ingestion** reconciles a successful job’s pending outputs. **Retry training** creates a new linked attempt following a terminal failure or cancellation. **New run** begins a separate request.
- A gate is reviewed in its run. Approval and champion acceptance are separate actions. **Reevaluate decision** refreshes evidence when the incumbent or policy changes. A changed context can require new approval. Past approvals stay in the audit history.
- An approved current champion can receive an immutable handoff. **Verify handoff** checks its canonical digest against the service’s issuance record and reports whether the champion is still current.
- **Resources & settings → Catalog history** reads the projected events for the selected scope. Select a record type, choose **Read history** and open an event for its JSON. The latest operational state can appear before the catalog catches up. Conflicts require operator reconciliation.

## Browser acceptance

Run from the app directory after installing the pinned pipeline runtime and application dependencies.

```sh
npm run build
npm run wb:browser
npm run wb:viewer
```

The browser suite starts the built Node API and worker on loopback port 4388 with an independent temporary root. It ignores the operator’s ordinary workspace path. Set `WB_BROWSER_PORT` for another port and `WB_BROWSER_EVIDENCE` for a distinct evidence directory. On macOS it uses an installed Google Chrome when available. Set `PLAYWRIGHT_CHANNEL` to choose another installed channel, or install Playwright Chromium with `npx playwright install chromium`.

The suite manipulates only its own temporary synthetic files. It withdraws an HTML card to check precise recovery, and temporarily withdraws a QA publication after preflight to exercise a failed attempt, restore and retry. A separate final attempt checks that an active job can be cancelled, with a distinct request and confirmation on the original job ID. The viewer test additionally uses a deliberately active fixture. These checks exercise the local transport and SQLite projection. They do not establish cloud IAM, Vertex, Firestore or BigQuery behavior.

The [recorded browser pass](../tests/workbench/evidence/browser-report.json) includes the five synthetic attempts, approval gates, artifact counts, model-card digests and catalog status. The [cancellation trace](../tests/workbench/evidence/cancellation-report.json) records the additional job and its confirmed timeline. The [download checks](../tests/workbench/evidence/downloads-report.json) cover twelve exports from that pass’s Production handoff run. They validate the downloaded envelopes and available nested contracts against the [published schemas](../public/contracts/workbench/) and check filenames and credential exclusions.

Screens from the same workspace show [empty onboarding](../tests/workbench/evidence/01-empty.png), [training review](../tests/workbench/evidence/02-review.png), [the model card](../tests/workbench/evidence/04-model-card.png), [a failed attempt](../tests/workbench/evidence/06-failed.png), [the issued handoff](../tests/workbench/evidence/08-handoff.png), [a weaker candidate](../tests/workbench/evidence/09-measured-comparison.png) [the laptop portfolio](../tests/workbench/evidence/12-laptop.png) and [confirmed cancellation](../tests/workbench/evidence/13-cancelled.png).
