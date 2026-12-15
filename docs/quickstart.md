# Quick start

Model Lifecycle keeps one champion model for each prediction target and horizon. It promotes that champion from Dev through QA to Prod, then shows what is serving and whether its inputs have drifted. Each path below takes a few minutes. The [README](../README.md) has the full reference.

## 1. Try it in demo mode (no cloud)

Needs Node.js 22.13 or later.

```sh
npm ci
npm run demo
```

The 30-day hospitalization project opens with simulated scores saved in your browser.

1. **Overview → Submit Challenger → Submit for evaluation.** The sample beats the champion by more than the 0.010 threshold, so it becomes the new champion.
2. **Promotion → Prepare QA handoff → Simulate QA run.** QA retrains the champion and checks it against QA's own champion.
3. **Prepare Prod handoff → Simulate Prod run → Simulate release.** The Prod handoff now shows the serving endpoint, and a later release links back to it.

To start over, use **Project settings → Reset Demo Data**. **Demo scenarios** at the bottom of the sidebar loads other starting points.

## 2. Check the monthly data and monitoring (local, needs uv)

```sh
uv run data/feed_monitoring.py prod
```

The command prints source-feed drift, row volumes, quality checks, and the champion's own five input features compared with a reference month. In the app, **Source Data** shows the same report, and the project **Overview** shows **Champion inputs in Prod**. To add the next month, follow [Monthly synthetic encounter data](../data/README.md#local-monthly-encounter-data).

To alert from a scheduled job, use `--fail-on drift --webhook "$MONITORING_WEBHOOK_URL"`. [Alerts](../data/README.md#alerts)

## 3. Add your own model project (live, needs a Dev environment)

Managed training supports binary outcomes scored by ROC AUC. Other problem types use **Import pipeline report** in the app.

1. Ask your data publisher for a dataset registration receipt and a `model-lifecycle-model-inputs/v1` manifest. [Example receipt](../public/datasets/dev/patient-observations-60d.json) · [Example model inputs](../public/datasets/dev/model-inputs-60d.json)
2. Add the publication:

   ```sh
   python3 infra/platform/bindings.py --onboard my-project \
     --registration path/to/registration.json \
     --model-inputs path/to/model-inputs.json
   ```

3. Run `npm run classic:dev`, then **Create Project** with the same ID, target and horizon. Register the receipt under **Data**, keep the **Patient ID + time** holdout, and open **Train models**.

## 4. Release to Prod

After QA and Prod pass, **Download handoff** gives your release workflow the Prod-trained model and every pin. After deploying, the workflow reports back so the app records what is serving:

```sh
curl -sf -X POST http://127.0.0.1:5173/api/release/record \
  -H 'Content-Type: application/json' -H 'X-Model-Lifecycle: workspace' \
  --data-binary @release.json   # {"handoff": <downloaded JSON>, "serving_ref": "...", "released_by": "..."}
```

[Release-consumer instructions](../infra/migration/README.md)

## Where to go next

| Task | Guide |
| --- | --- |
| Train in Dev and promote | [README: Train in Dev](../README.md#train-in-dev-and-promote-a-champion) |
| Add a project to managed training | [Training pipelines](training-pipelines.md#add-a-model-project-to-managed-training) |
| Monthly data, monitoring and alerts | [Data README](../data/README.md#feed-monitoring) |
| Cloud setup, cutover and rollback | [Operator runbook](../infra/migration/README.md) |
