# Proposal: signed releases in the constitution (123, wave 2)

Wave 1 needs no amendment. This text is for wave 2 and isn't in force until the founder approves it. Version 1.19.0
would become 1.20.0.

## Wording to add to Principle I

> - A project owner MAY approve a signed-release program for one app and environment by the hash of the host plan that
>   installs it. The program runs on the app's server with no listening port and MAY, without asking again, build and
>   deploy a commit of that app's repository only when a tag signed by one of the keys in that plan names the commit, this
>   deployment and a number higher than every one tried before, and has not expired. It MUST check all of this on the server
>   before anything from the commit runs, MUST keep the running version when a check or the deploy fails, and MUST record each
>   release and each refusal with its reason. The installing plan MUST name the keys, the repository, the program's hash and the
>   build's limits; changing any of them is a new plan and a new approval. The program's access to the Git host MUST be
>   read-only and limited to that repository, and no private signing key may be on the server or at the Git host. The approval
>   MUST be refused while a deploy runner, or a login the Git host holds that can do more than read, is on that server. Servers,
>   firewalls, DNS, deleting data and restores stay outside it, except what the app's own release command does to its data.
>   The plan, design summary and guide MUST state plainly that whoever holds a listed key can run any code on that server,
>   and that anyone with root there can bypass the check.

In "Technology and Security Constraints", the CI/CD line gains: "with signed releases, no credential for the server at the Git host
beyond the optional read-only check, and a read-only deploy key on the server".

## For the founder

**What it protects.** Your server and your app's secrets, from whoever runs the Git host, breaks into it, or gets push access.
They can no longer start anything on the server or read a secret from the host.

**What it doesn't.** They can still read your code, delete it, or hold a release back. It doesn't help if you sign bad code, or if
your own computer is taken over. Whoever gets your signing key and push access can run anything on the server.

**What changes for you.** A push no longer deploys. You run `opscrew release`, look at what changed, and confirm. The server builds
the app itself, so it needs more memory and a build takes longer. Results are in `opscrew status`, not on the Git host's page.
Secrets that were at the Git host should be replaced once.

**Your choices:**

1. **Is a release from your own computer enough at first?** It protects just as well and needs no change to these rules. Signing
   adds releases by people or computers that have no login to the server. *Recommendation: ship that first, signing right after.*
2. **One command for each release, or every signed push deploys?** With every push, the host could deploy an unfinished commit you
   signed, or send staging's to production. *Recommendation: one command.*
3. **May the production server build the app?** Until now never. *Recommendation: yes, only with this setting, and with a memory limit.*
4. **Do you approve the wording above?** *Recommendation: yes, when the signing part is about to be built.*
