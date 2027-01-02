# What OpsCrew's pull requests say

OpsCrew puts what it changes in your repository into a pull request (a merge request on
[GitLab](gitlab.md)), and never merges it. Its description says what the pull request changes and
what merging it does, so you don't have to read generated files to find out:

```markdown
**What changes**
- **Environment variables added:** `APP_OAUTH_CLIENT_ID` (secret), `APP_OAUTH_CLIENT_SECRET` (secret)
- **Recovery copy:** updated to match

Merging this deploys the app.
```

## What it names

- **Environment variables** that were added, removed or changed (from secret to plain, for example),
  by name. A value is never there, not even a plain one's.
- **New values** of variables your app already has, by name. They come with the encrypted
  [recovery copy](secrets-recovery.md), where nobody can see what changed, so the commit that carries
  the copy names them in its message: `OpsCrew-New-Values: prod: STRIPE_SECRET_KEY`. When a commit has
  no such line, the description says that the copy may hold new values.
- **Rotated credentials**, by their names in [`opscrew rotate`](credential-rotation.md).
- **Settings of the plan**, each as it was and as it is now: services, servers, sizes, domains,
  checks. An address, an account ID, a user's folder or anything that looks like a secret is only
  "changed".
- **Files OpsCrew writes**, by kind, and why they change: because of the settings above, or only
  because a newer OpsCrew writes them. Which files those are is in the pull request's list of changed
  files.
- **What to do before you merge**, when there is something: secrets to store, your router's settings,
  repository variables to add.
- **What merging does**: whether it [starts a deploy](when-deploys-run.md), and of which
  environments. While something pauses an environment's deploys, such as a
  [rollback](rollback.md#deploys-pause-after-a-rollback) or an unfinished
  [rotation](credential-rotation.md), it names that environment and what ends the pause. When OpsCrew
  can't read from GitHub whether they are paused, it says "unless its deploys are paused". The
  description is as of the last push: it doesn't change when the pause ends.

A pull request that sets an environment up for the first time lists what it adds and what to check
instead. That list stays when another command, such as `opscrew rotate`, pushes to the same pull
request: the command adds its own words above it.

## Your own words stay

Each push to an open pull request brings the description up to date, after you approved the change.
OpsCrew's part stands between two lines that your Git host doesn't show. What you write above or below
them stays, a box you ticked stays ticked, and so does a title you gave the pull request. What you
write while OpsCrew waits for your approval stays too.

If you remove one of the two lines, OpsCrew can't tell its part from yours any more: it keeps the whole
text and adds its part below it. It does the same with a description from an older OpsCrew that
somebody edited.

If your Git host refuses the new description, OpsCrew says so in one line and goes on: the files are
pushed, and the description stays as it was until the next push.

A long list is cut with the number of entries left out. Git hosts limit how long a description can
be; [Azure DevOps](azure-devops.md) allows 4,000 characters. Where OpsCrew's part doesn't fit,
it leaves out notes and settings first, and names the variables and what merging does to the last.
