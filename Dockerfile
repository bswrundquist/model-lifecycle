# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS frontend
WORKDIR /opt/app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM ghcr.io/astral-sh/uv:0.9.27 AS uv
FROM node:24-bookworm-slim AS runtime
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git libgomp1 tini && rm -rf /var/lib/apt/lists/*
ENV HEALTHPIPE_ROOT=/opt/healthpipe UV_PYTHON_INSTALL_DIR=/opt/python \
    WB_ROOT=/tmp/workbench PYTHONDONTWRITEBYTECODE=1
ARG HEALTHPIPE_COMMIT=76f37e5fb6725a35c55026b2843d281ff7ea704d
RUN --mount=from=pipeline,source=/,target=/mnt/pipeline \
    git clone --no-checkout /mnt/pipeline/source.bundle /opt/healthpipe && \
    git -C /opt/healthpipe checkout --detach "$HEALTHPIPE_COMMIT" && \
    git config --system --add safe.directory /opt/healthpipe
WORKDIR /opt/healthpipe
RUN uv sync --locked --no-dev --python 3.12 && uv cache clean
WORKDIR /opt/app
COPY workbench/legacy-requirements.txt workbench/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv --python 3.12 workbench/.venv && \
    uv pip install --link-mode=copy --python workbench/.venv/bin/python -r workbench/legacy-requirements.txt
COPY --from=frontend /opt/app /opt/app
ENV NODE_ENV=production WB_MODE=cloud PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["npm","run","wb:api"]
