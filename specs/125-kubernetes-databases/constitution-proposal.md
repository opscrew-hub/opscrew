# Proposal: scheduled restore drills in a Kubernetes cluster (125, wave 3)

Waves 1 and 2 need no amendment. This text isn't in force until the founder approves it. It is a minor version of the
constitution.

## Wording to add to Principle I

In the paragraph about programs OpsCrew installs, after the sentence about a shared hosting account:

> The same holds for a scheduled restore drill in a namespace of a Kubernetes cluster the user already runs, installed through a
> manifest plan approved by its hash. It holds no permission in the cluster and no key that opens the copies outside it, it MUST
> prove that its copy can reach no network before it opens the data, and it MUST NOT run where the cluster doesn't enforce that.

## For the founder

**What it is:** once a week, say, the cluster restores its newest backup into a throwaway database, checks it and deletes it, without
asking each time. Servers, Portainer and hosting accounts already have this. Clusters aren't named in the rule yet.

**What it risks:** the database's data is on a second volume in the same namespace until the drill ends. Whoever can read that
namespace can already read the database.

*Recommendation: approve. Until then a drill runs only when you start it.*
