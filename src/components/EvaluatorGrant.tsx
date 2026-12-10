import { Snippet } from './Snippet'

const impersonation = /impersonate (ml-model-evaluator@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com)/

/** When held-out scoring is refused for lack of impersonation rights, show the grant an admin can run. */
export function EvaluatorGrant({ error }: { error?: string }) {
  const match = error?.match(impersonation)
  if (!match) return null
  const [, account, project] = match
  const grant = `gcloud iam service-accounts add-iam-policy-binding ${account} \\
  --project=${project} \\
  --member="user:$(gcloud config get-value account)" \\
  --role=roles/iam.serviceAccountTokenCreator`
  const terraform = `cd infra/platform
terraform workspace select dev
terraform apply -var='evaluator_users=["user:YOUR_EMAIL"]'`
  return (
    <div className="snippet-list">
      <p>
        The app scores held-out data as <code>{account}</code>, so the Google account in the server’s
        application-default credentials needs permission to act as it. A project admin can grant it, then select{' '}
        <strong>Check evaluator access</strong> again. Changes can take a minute to apply.
      </p>
      <Snippet label="Allow your account to use the evaluator" code={grant}>
        Run as a project admin. The grant applies to the account that gcloud is signed in as.
      </Snippet>
      <Snippet label="Or keep the grant in Terraform" code={terraform}>
        Replace <code>YOUR_EMAIL</code>, or list several principals. Removing an entry revokes it on the next apply.
      </Snippet>
    </div>
  )
}
