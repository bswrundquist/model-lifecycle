FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir google-cloud-storage==3.1.0 polars-lts-cpu==1.27.1 xgboost-cpu==3.0.2 catboost==1.2.8 jsonschema==4.25.1
COPY data/objects.py data/population.py data/recipe_scoring.py data/routing.py data/validate_recipe.py data/
COPY infra/stage-bindings.json infra/
COPY public/challenger-report.schema.json public/
COPY public/contracts/training-result-v1.schema.json public/contracts/
COPY training_results/ingest.py training_results/
ENV PYTHONPATH=/app/data OMP_NUM_THREADS=1
USER 65532:65532
ENTRYPOINT ["python", "-u", "training_results/ingest.py"]
