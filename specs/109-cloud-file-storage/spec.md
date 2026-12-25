# Feature 109: File storage for apps on AWS and Google Cloud

**Status**: planned for 0.2.18. **Issue**: [#574](https://github.com/opscrew-hub/opscrew/issues/574).
**Input**: found with #540. An app that keeps files in S3 gets a bucket from OpsCrew on a server,
and none on AWS or Google Cloud, where `design` tells the user to bring one.

## User stories

**US1 (P1): the app gets its bucket.** "My app uploads to S3. OpsCrew puts it on AWS with a private
bucket, and uploads work without me making a key."

1. **Given** an app that uses object storage and has no bucket of its own, **when** the user designs
   it for AWS or Google Cloud, **then** the plan has a private bucket with its price.
2. **Given** that plan is provisioned and deployed, **then** the app's web process, workers and
   release command find the bucket's name, region and sign-in where they look for them.
3. **Given** an app that uploads from the browser or hands out signed links, **then** both work on
   the app's own addresses, and the plan says how long a link can live.

**US2 (P1): files aren't lost by accident.** `opscrew destroy` keeps the bucket unless the user asks
for its deletion and types the app's name, as on a server. Nothing fails halfway because of files.

**US3 (P2): see it.** `opscrew status` shows the bucket, that it is private, and its size where the
cloud gives that for free.

## Requirements

- **FR-10901** `design` offers the bucket on every kind of compute that can give the app a sign-in,
  with storage, requests and traffic out in its price. Where the compute can't (Lightsail), it says
  which one can.
- **FR-10902** A bucket the user already has stays: when the app's values name one, or an endpoint
  elsewhere, OpsCrew plans none and says so.
- **FR-10903** On AWS the app signs in with its own role and gets no key. The role reaches this one
  bucket and nothing else.
- **FR-10904** On Google Cloud an app that uses Google's own client signs in with its service
  account. An app that speaks only S3 gets one S3-style key, of an account that reaches this one
  bucket. The approval names that key. Its secret goes from the cloud's answer straight into Secret
  Manager, never into a plan, the state, a log or a report. `opscrew rotate` replaces it.
- **FR-10905** The bucket refuses public access and unencrypted connections. Browser uploads are
  allowed only from the app's own addresses, and only when the app uses them.
- **FR-10906** Uploads that never finished are removed after 7 days. Old versions are kept as
  feature 104 decides (its T10404).
- **FR-10907** `destroy`, and a design that drops the bucket, say what happens to the files before
  the approval. Keeping them is the default, and the report says where they are.
- **FR-10908** An existing bucket keeps its name and its files: nothing in the next provision
  replaces it. An app without storage renders the same bytes.
- **FR-10909** When the app's code passes keys itself, `design` says that it won't work with the
  role, and `adapt` changes it.

## Not in scope

Moving the files between a server and a cloud is part of a move (feature 104, T10405 and T10406).
Azure's storage exists since #540; its `destroy` gets US2 here too, since it has the same gap.

## Success criteria

- **SC-10901** For every compute kind that OpsCrew offers on the two clouds, a test shows the
  sign-in, the settings and the rights in the rendered files, or the refusal.
- **SC-10902** No test finds the S3-style key's secret in a plan, a state, a log, a report or an
  error.
- **SC-10903** A destroy of an app with files ends whole in both cases: files kept, files deleted.
