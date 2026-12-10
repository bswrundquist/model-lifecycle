-- Second Dev batch. Run with register.sql after the original receipt and training report.
CREATE OR REPLACE TEMP TABLE entered_deliveries AS SELECT * FROM data_deliveries WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_snapshots AS SELECT * FROM dataset_snapshots WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_splits AS SELECT * FROM split_assignments WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_submissions AS SELECT * FROM model_submissions WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_scores AS SELECT * FROM evaluation_results WHERE FALSE;

-- Full patient_time held-out membership. The report records 186 positives, 1,154 negatives,
-- 141,413 positive-negative wins and 90 ties. Each patient-day carries unit weight.
INSERT INTO entered_scores (
  model_project_id, evaluation_run_ref, model_version_id, metric_id, evaluation_split_version_id,
  scoring_spec, population_sha256, scored_rows, score, report, measured_at
)
VALUES (
  'hospitalization-30d', 'manual-roc-auc-20261206T190418601960Z',
  'centroid-bc91722829cf311265c44a7a9e25843963e47b046696cf714c9012c690053232', 'roc_auc',
  'gcs-split-c0d0bd8c179d5d697e3f70ccf270e7ec63ac215ac5eb36f697c1d948203c958a',
  STRUCT('gs://ml-lifecycle-shared-ml-challenger-dev/hospitalization-30d/manual-evaluations/scoring-specs/a503491a02ee65403598b7474d4eb8e8c488d8d937a5e1bf50b4aaa1b648e80e.json' AS uri,
    '1796583945958843' AS generation, 'a503491a02ee65403598b7474d4eb8e8c488d8d937a5e1bf50b4aaa1b648e80e' AS sha256),
  'df9e83a1ae57e2f2f57bb5e53057e3a998688bf0b27079c42e2786046a454a34', 1340,
  BIGNUMERIC '0.659035426100892641',
  STRUCT('gs://ml-lifecycle-shared-ml-challenger-dev/hospitalization-30d/manual-evaluations/reports/manual-roc-auc-20261206T190418601960Z/5905b9eb50ea74b9429a25baf5596ad632d1d88e1819c3f660eabb91b3eeb0b7.json' AS uri,
    '1796583946184204' AS generation, '5905b9eb50ea74b9429a25baf5596ad632d1d88e1819c3f660eabb91b3eeb0b7' AS sha256),
  TIMESTAMP '2026-12-06 19:04:18.601960+00'
);
