# Model Lifecycle desktop

This package connects to the shared Google Cloud workbench in `foundation-main-42jk`. Your computer serves the dashboard and forwards authenticated requests. Vertex AI trains the models. Cloud Run, Firestore, BigQuery and Cloud Storage keep working when you close the app.

**The current pilot uses synthetic data in Dev, QA and Production.** Treat the results as examples. Training uses real, billable cloud resources. Use only the approved synthetic publications for this pilot.

## First sign-in

1. Ask the administrator to register your Google account for the models and environments you need and give you your own `desktop.json`. Start with viewer access to explore results. Never use another person's registration or a service account key.
2. Install Node.js 22.13 or later with npm and the Google Cloud CLI. Extract the ZIP to a private folder on your computer. Save your assigned file at `infra/workbench/desktop.json` inside that folder.
3. Open a terminal in the extracted folder containing `package.json`. Sign in with the registered Google account and start the app. All application dependencies are bundled.

```sh
gcloud auth login
gcloud config get-value account
npm start
```

On macOS the default browser opens automatically. On other systems use the private one-time link printed in the terminal within two minutes. Keep the terminal open. Never forward the launch link or expose the local port. For subsequent visits run `npm start`. Press Ctrl+C to stop the dashboard.

## First review

1. Choose **View permissions**. Confirm the expected models, environments and roles, Google Cloud CLI and IAP access, and Vertex AI training.
2. In **Portfolio**, open a champion in an authorized environment. Check the comparison, evaluation population and **Open model card**. Use **Model families** to compare related models. **Data** lists approved training publications and **Source Data** shows the upstream records.
3. For a binary classifier, **Compare thresholds** previews tradeoffs on the development split. The test metrics and champion stay frozen. A contributor can choose **Use rule in new run** and **Review training** to inspect the destination. Stop at the review unless you intend to submit a billable job.
4. **Copy page link** shares a view with another authorized user once their own dashboard is running. It grants no access.

## If you cannot connect

- **Missing configuration or denied access** — Check the active Google account and ask the administrator to confirm your personal desktop registration and access to the required model and environment.
- **Expired session or port in use** — Stop the previous dashboard with Ctrl+C, run `npm start` and use the newly opened window.
- **Interrupted training request** — Check **Runs & comparisons** for the original run before submitting another request. Share its ID and any support ID with the administrator. Keep credentials, tokens and one-time links private.
