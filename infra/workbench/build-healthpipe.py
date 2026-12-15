"""Build the pinned synthetic Dev pipeline images in the same approved Cloud Build project."""
import json
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
config = json.loads((here / 'central.tfvars.json').read_text())
app, registry = config['application'], config['registry']
project = app['project']
root = here.parents[2] / 'vertex-ai-pipelines'
pin = json.loads((here / 'examples/registration.json').read_text())['pipelines'][0]['commit']
images = f"{registry['region']}-docker.pkg.dev/{registry['project']}/{registry['images']}"
entries = ['simple_classification', 'simple_multiclass_classification', 'simple_regression']
paths = ['.dockerignore', 'LICENSE', 'README.md', 'src', 'uv.lock', 'pyproject.toml',
         'tools/docker/train.Dockerfile', 'tools/docker/debian.sources', 'components/nbconvert/Dockerfile']
steps = []
tags = []
for entry in entries + ['nbconvert']:
    tag = f'{images}/{entry}:$BUILD_ID'
    tags.append(tag)
    args = ['build', '--build-arg', 'GIT_COMMIT=' + pin, '-t', tag]
    if entry == 'nbconvert':
        args += ['-f', 'components/nbconvert/Dockerfile']
    else:
        component = f'pipelines/{entry}/components/train'
        paths += [component + '/config.yaml', component + '/model_card.ipynb']
        args += ['-f', 'tools/docker/train.Dockerfile', '--build-arg', 'COMPONENT_PATH=' + component,
                 '--build-arg', 'IMAGE_REF=' + tag, '--build-arg', 'SCENARIO=' + entry]
    steps.append(dict(name='gcr.io/cloud-builders/docker', env=['DOCKER_BUILDKIT=1'], args=args + ['.']))
with tempfile.TemporaryDirectory() as stage:
    source = Path(stage) / 'pipeline.tar.gz'
    subprocess.run(['git', '-C', root, 'archive', '--format=tar.gz', '-o', source, pin, '--', *paths], check=True)
    manifest = Path(stage) / 'cloudbuild.json'
    manifest.write_text(json.dumps(dict(steps=steps, images=tags, timeout='1800s',
                                        options=dict(logging='CLOUD_LOGGING_ONLY', machineType='E2_HIGHCPU_8'))))
    subprocess.run(['gcloud', 'builds', 'submit', source, '--project', project, '--region', app['region'],
                    '--service-account', f"projects/{project}/serviceAccounts/{config['name']}-builder@{project}.iam.gserviceaccount.com",
                    '--gcs-source-staging-dir', f"gs://{app['build_bucket']}/source",
                    '--config', manifest, '--format=json(results.images)'], check=True)
