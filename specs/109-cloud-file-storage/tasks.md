# Tasks: File storage for apps on AWS and Google Cloud (109)

One pull request, `claude/574-cloud-storage`. Starts from 104's T10404, which has the buckets'
versioning.

- [x] T10900 (lead) `research.md`, `spec.md`, `plan.md` and this file
- [x] T10901 AWS, and what both clouds share
  - **Owns:** `packages/providers/aws/src/**`, `packages/agents/src/{aws,design}/**`,
    `packages/agents/src/shared/**` for the settings, `packages/detect/src/storage.ts`, the adapt
    step's storage part, `packages/secops/src/policies/aws.ts`, their tests, `docs/guide/aws.md`
  - **Accept:** decisions 1 to 4, 7, 8 and 9; US1; FR-10901 to FR-10903, FR-10905, FR-10906,
    FR-10908, FR-10909; SC-10901 for AWS. A plan test proves that no deployed bucket or instance is
    replaced.
  - **Not tested live:** the role's sign-in on each compute, for the release command and from a
    container on the EC2 server too; signed links and browser uploads; a bucket of 0.2.17 at AWS.
  - **Effort:** high.
- [x] T10902 Google Cloud (after T10901)
  - **Owns:** `packages/providers/gcp/src/**`, `packages/agents/src/{gcp,rotate}/**`,
    `packages/secops/src/policies/gcp.ts`, their tests, `docs/guide/gcp.md`
  - **Accept:** decisions 5, 6, 8 and 9; US1; FR-10904; SC-10901 for Google Cloud; SC-10902. A test
    stops the run between the key and its storing, and in each step of the rotation.
  - **Not tested live:** an S3 client against Cloud Storage (checksums, uploads in parts, deleting
    many at once), the key's making and rotation, a container on Compute Engine reaching the server's
    sign-in, links signed without a key.
  - **Effort:** high.
- [x] T10903 Destroy and status, all three clouds (after T10902)
  - **Owns:** `packages/agents/src/{destroy,status}/**` and `src/{aws,azure,gcp}/operations.ts` for
    these, their tests, the guides of the three clouds
  - **Accept:** decisions 10 and 11; US2, US3; FR-10907; SC-10903.
  - **Not tested live:** a kept bucket connected again, emptying a large one, the clouds' own counts in
    `status`, the replacement of an Azure storage account named by 0.2.17.
  - **Effort:** medium.
- [ ] T10904 Live (founder, after the release): `docs/e2e-coverage.md` has the steps per cloud
