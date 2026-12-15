FROM python:3.12-slim-bookworm
ENV POLARS_MAX_THREADS=2 PYTHONDONTWRITEBYTECODE=1
WORKDIR /publisher
RUN pip install --no-cache-dir polars==1.27.1 google-cloud-storage==3.18.0
COPY . .
USER 65532:65532
ENTRYPOINT ["python","publish.py"]
