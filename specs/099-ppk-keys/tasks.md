# Tasks: PuTTY private keys (099)

One pull request, `claude/483-ppk-keys`, stacked on #497.

- [ ] T9901 The parser and the converter
  - **Owns:** `packages/core/src/ppk.ts`, its test, `packages/core/src/index.ts`
  - **Accept:** FR-9901 to FR-9903 and SC-9901. Test keys are generated at run time by a small
    writer in the test; no key file is committed. One test each for a wrong MAC, a
    truncated file, CRLF line ends, an encrypted file, an unknown version and `ssh-dss`. The
    `ssh-keygen` check skips with a clear message when the tool is absent.
  - **Effort:** medium.
- [ ] T9902 The converted file and its call sites
  - **Owns:** `packages/core/src/ssh-key-file.ts` and its test, `packages/core/src/index.ts`,
    `packages/agents/src/shared/remote.ts`, `packages/agents/src/addons/status.ts`,
    `packages/connectors/sftp/src/files.ts`, their tests, and the callers that must pass the
    OpsCrew home or the redactor through.
  - **Depends:** T9901.
  - **Accept:** FR-9904 to FR-9907 and SC-9902, for the Windows and POSIX paths. With an OpenSSH
    key, every command's arguments stay exactly as they are.
  - **Effort:** high.
- [ ] T9903 The guide
  - **Owns:** `docs/guide/own-server.md`, `docs/guide/sftp.md`, `docs/guide/runners.md`
  - **Accept:** each page says that a `.ppk` file works, and what to do with an encrypted one.
  - **Effort:** low.
- [ ] T9904 The two other keys a user gives (added by the lead, 2026-12-23)
  - **Owns:** `packages/agents/src/provision/storage.ts`, `packages/agents/src/provision/created.ts`,
    their tests, and the guide pages that name these keys
  - **Depends:** T9901, T9902.
  - **Accept:** FR-9908 and FR-9909. A `.pub` beside the key still wins. The converted text of the
    backup copies' key is registered with the redactor.
  - **Effort:** medium.
