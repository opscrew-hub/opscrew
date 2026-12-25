# Plan: 109

Facts and sources: `research.md`. Code goes in `packages/providers/{aws,gcp}/src`,
`packages/agents/src` (design, provision, destroy, rotate, status) and `packages/detect`.

## Decisions

1. **The plan's shape stays.** The bucket is `target.components.storage` (`s3` or `gcs`), as plans
   from 0.2.17 and `cloud-data.ts` have it. `storage.objectStorage` stays a server's. The HCL
   addresses and names of deployed buckets stay, so none is replaced.
2. **When it is offered:** detection finds object storage, and the user's values name neither a
   bucket nor an endpoint elsewhere. Otherwise their storage stays and `design` says so. The user
   can add or drop the bucket with the same choice as on a server.
3. **AWS, per compute:**
   - `ecs-fargate`, `ecs-ec2`: a task role of its own for web and workers. The execution role gets
     nothing.
   - `ec2-compose`: the instance's profile, shared with the DNS policy; the hop limit is 2 with
     storage. Every container on that server can then reach this one bucket, and the plan says so.
     Neither change replaces the instance; a plan test proves it.
   - `lambda-web`, `lambda-event`: a policy on the function's role.
   - `lightsail-containers`: refused with storage, naming ECS and EC2. No keys are made for it.
   - The release command and the data task (104) are tasks of their own: the release command runs as
     the app and gets the app's role, the data task doesn't.
4. **AWS, settings:** the app's own bucket variable names, `AWS_REGION` and `AWS_DEFAULT_REGION`.
   Never the two keys, `AWS_SESSION_TOKEN` or an endpoint, and none of Lambda's reserved names. They
   aren't secret, and reach every compute through the road its other settings take.
5. **Google Cloud, two ways,** chosen by what the app uses (detection learns Google's client):
   - Google's client: the runtime service account, as today, and the bucket's name. The right to sign
     links is granted on that account itself only when the app signs links.
   - An S3 client: a service account for storage only, with `objectUser` on this bucket, and an HMAC
     key for it. Settings: endpoint `https://storage.googleapis.com`, region `auto`, the key, and
     `AWS_REQUEST_CHECKSUM_CALCULATION` and `AWS_RESPONSE_CHECKSUM_VALIDATION` on `when_required`,
     which is safe whether or not Google takes the newer checksums.
6. **The HMAC key is made after the apply by the connector,** not by Terraform, whose state would
   keep the secret in plain text. The approved plan names it. Its access id is recorded; the secret
   goes into Secret Manager in the same step. A run that stopped between the two deletes the key it
   can't use and makes another. `rotate storage` makes, stores, deploys, checks, then deletes the old
   one. `destroy` deletes it. An organisation that forbids such keys gets that said, with the way out.
   Decided in the review (2026-12-25): one run at a time changes the key, through a label on the secret
   that holds its id, set with that secret's etag and valid for at most 10 minutes by Google's clock.
   A run that was cut off can block another for that long. The secret is written first and the id last,
   so a kill between the two leaves the old id, and the next run repairs it with a whole new key.
7. **Links on AWS live as long as the role's sign-in,** a few hours. `design` says so when the app
   signs links, and the guide shows what to do instead (sign when the page is opened). No long-lived
   key is made for it.
8. **Browser uploads:** the rule exists only when detection sees signed uploads. Origins are the
   domain and `www`; without a domain, the address the cloud gives the app, added by the first
   provision that knows it.
9. **The bucket's guards:** TLS only and an abort rule of 7 days on AWS; an abort rule on Google
   Cloud. Versioning and its keep time come from 104's T10404, in the same resources.
10. **Destroy,** all three clouds: before anything is removed, the bucket is looked at. Without
    `--delete-data` it leaves the state and stays, and the report names it, its price and how to
    delete it. With it, the typed name and the count of files are in the approval, every version is
    deleted first, then the rest goes. The same choice when a design drops the bucket.
11. **Status:** one row per bucket from calls that cost nothing: it exists, it's private, and its
    size where the cloud's metrics have it.

## Safety

- Principle I: the bucket, the rights, the key and every deletion are in a plan bound to its hash.
- Principle IV: FR-10904. Error texts of the key's calls are redacted before they are shown.
- The new standing credential is one key per app and environment, for one bucket, on Google Cloud
  only, and only for apps that speak nothing but S3. Servers have the same today.

## Not tested before the release

S3 clients against Cloud Storage for real (checksums, multi-part, deleting many at once), and
containers under Compose reaching the VM's sign-in. Both are steps of the live test.
