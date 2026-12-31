import { canonicalJson, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { deployApp, FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  DEPLOY_KEY,
  desiredFor,
  planFor,
  portainerDesired,
  portainerPassword,
  provision,
  rejection,
  removeApp,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
  TUNNEL_COMPOSE,
  TUNNEL_ID,
  tunnelDesired,
  tunnelToken,
} from "./__fixtures__/helpers";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planTeardown, planUndo } from "./plan";
import { appRecord } from "./steps";
import type { HostPlan } from "./types";

const codes = (plan: HostPlan) => plan.findings.map((finding) => finding.code);
const stateOf = (plan: HostPlan, id: string) => plan.steps.find((step) => step.id === id)?.state;
const paramsOf = (plan: HostPlan, id: string) => plan.steps.find((step) => step.id === id)?.params;

describe("hostPlanHash", () => {
  it("is the SHA-256 of canonical JSON, whatever the key order", async () => {
    const plan = await planFor(new FakeHost());
    const { findings, steps, ...rest } = plan;
    const reordered = JSON.parse(JSON.stringify({ findings, steps, ...rest })) as HostPlan;
    expect(Object.keys(reordered)[0]).toBe("findings");
    expect(hostPlanHash(reordered)).toBe(hostPlanHash(plan));
    expect(hostPlanHash(plan)).toMatch(/^[0-9a-f]{64}$/);
    expect(hostPlanHash(plan)).toBe(sha256Hex(canonicalJson(plan)));
  });

  it("changes when any parameter changes", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    const a = planHost(facts, desiredFor(fake), "opscrew provision");
    const b = planHost(
      facts,
      desiredFor(fake, { deploy: { user: "deploy", publicKey: `${DEPLOY_KEY}2` } }),
      "opscrew provision",
    );
    expect(hostPlanHash(a)).not.toBe(hostPlanHash(b));
  });
});

describe("planHost: steps", () => {
  it("keeps root on key-only logins when the user connects as root", async () => {
    const plan = await planFor(new FakeHost({ login: "root" }));
    expect(paramsOf(plan, "sshd")).toEqual({
      permitRootLogin: "prohibit-password",
      disablePasswords: true,
      kbdInteractiveOff: true,
      moduliFile: true,
    });
    expect(plan.steps.find((step) => step.id === "sshd")?.title).toMatch(
      /root keeps key-only logins/,
    );
  });

  it("turns root logins off when the user connects with sudo", async () => {
    const fake = new FakeHost({ login: "alice", sudo: "nopasswd" });
    expect(paramsOf(await planFor(fake), "sshd")?.permitRootLogin).toBe("no");
  });

  it("leaves keyboard-interactive alone when AuthenticationMethods is customised", async () => {
    const fake = new FakeHost();
    fake.sshdBase.authenticationMethods = "publickey,keyboard-interactive";
    expect(paramsOf(await planFor(fake), "sshd")?.kbdInteractiveOff).toBe(false);
  });

  it("needs an explicit choice before turning passwords off for users without keys", async () => {
    const fake = new FakeHost();
    fake.users.set("bob", { uid: 1001, password: true, keys: [], groups: ["bob"] });
    const plan = await planFor(fake);
    expect(stateOf(plan, "sshd")).toBe("blocked");
    expect(codes(plan)).toEqual(["password-users-without-keys"]);
    expect(plan.findings[0]?.message).toContain("bob");

    const off = planHost(
      await inspectHost(fake),
      desiredFor(fake, { disablePasswords: true }),
      "opscrew provision",
    );
    expect(codes(off)).toEqual([]);
    expect(paramsOf(off, "sshd")?.disablePasswords).toBe(true);
    const keep = planHost(
      await inspectHost(fake),
      desiredFor(fake, { disablePasswords: false }),
      "opscrew provision",
    );
    expect(paramsOf(keep, "sshd")).toMatchObject({
      disablePasswords: false,
      kbdInteractiveOff: false,
    });
  });

  it("opens the SSH port sshd really uses, and web ports only in public mode", async () => {
    const fake = new FakeHost();
    fake.sshdBase.port = [2222];
    fake.listeners = [{ proto: "tcp", address: "0.0.0.0", port: 2222, process: "sshd" }];
    const publicPlan = await planFor(fake, desiredFor(fake, { sshPort: 2222 }));
    expect(paramsOf(publicPlan, "ufw")).toEqual({
      sshPorts: "2222",
      sshRulePorts: "2222",
      webRules: "80/tcp 443/tcp 443/udp",
      web: true,
      enable: true,
      install: false,
    });
    expect(publicPlan.steps.find((step) => step.id === "ufw")?.title).toContain(
      "SSH (port 2222), HTTP and HTTPS",
    );
    const tunnelPlan = await planFor(fake, tunnelDesired(fake, { sshPort: 2222 }));
    expect(paramsOf(tunnelPlan, "ufw")).toMatchObject({ sshPorts: "2222", web: false });
  });

  it("opens no web ports for a server with no web, and a busy port 80 is no conflict", async () => {
    const fake = new FakeHost();
    fake.ufwActive = true;
    fake.ufwRules = [{ rule: "allow 22/tcp", comment: null }];
    fake.listeners.push({ proto: "tcp", address: "0.0.0.0", port: 80, process: "nginx" });
    const plan = await planFor(fake, desiredFor(fake, { web: false }));
    expect(codes(plan)).not.toContain("web-ports-in-use");
    expect(plan.steps.filter((step) => step.state === "blocked")).toEqual([]);
    expect(paramsOf(plan, "ufw")).toMatchObject({ webRules: "" });
    expect(stateOf(plan, "ufw")).toBe("in-place");
    expect(plan.steps.find((step) => step.id === "ufw")?.title).not.toContain("HTTP");
  });

  it("also allows the port systemd's ssh.socket really listens on", async () => {
    const fake = new FakeHost();
    fake.listeners = [{ proto: "tcp", address: "0.0.0.0", port: 2200, process: "systemd" }];
    const plan = await planFor(fake, desiredFor(fake, { sshPort: 2200 }));
    expect(paramsOf(plan, "ufw")?.sshPorts).toBe("22 2200");
    expect(codes(plan)).toEqual([]);
  });

  it("installs ufw when it is missing (Debian)", async () => {
    const fake = new FakeHost({ os: "debian-12" });
    fake.packages.delete("ufw");
    expect(paramsOf(await planFor(fake), "ufw")).toMatchObject({ install: true, enable: true });
  });

  it("plans the tunnel connector with the caller's Compose file and no secret", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake, tunnelDesired(fake));
    expect(paramsOf(plan, "tunnel-connector")).toEqual({
      app: "shop",
      compose: TUNNEL_COMPOSE,
      tunnelId: TUNNEL_ID,
      needsToken: true,
    });
    const step = plan.steps.find((item) => item.id === "tunnel-connector");
    expect(step?.title).toContain("cloudflare/cloudflared:2026.5.1");
    expect(step?.scope).toBe("app");
    expect(step?.reason).toContain(
      "the app's own Compose project shop-tunnel in /srv/opscrew/cloudflared/shop",
    );
  });

  it("writes OpsCrew's daemon.json only where there is none, and never overwrites the user's", async () => {
    const fresh = new FakeHost();
    const plan = await planFor(fresh);
    expect(stateOf(plan, "docker-daemon")).toBe("change");
    expect(plan.steps.find((step) => step.id === "docker-daemon")?.reason).toMatch(/restarts once/);

    const busy = new FakeHost();
    busy.packages.set("docker-ce", "5:28.5.1-1");
    busy.packages.set("docker-compose-plugin", "2.39.4");
    busy.packages.set("docker-buildx-plugin", "0.29.1");
    busy.dockerRunning = true;
    // Only OpsCrew's own containers run (see setup-steps.test.ts for the user's own): here the
    // tunnel connector of an app, in its folder.
    busy.files.set("/srv/opscrew/cloudflared/shop/compose.yaml", TUNNEL_COMPOSE);
    busy.containers.push({ name: "cloudflared", project: "shop-tunnel", ports: "" });
    expect((await planFor(busy)).steps.find((step) => step.id === "docker-daemon")?.reason).toMatch(
      /without restarting your running containers/,
    );

    busy.files.set("/etc/docker/daemon.json", '{ "data-root": "/mnt/docker" }\n');
    const kept = (await planFor(busy)).steps.find((step) => step.id === "docker-daemon");
    expect(kept?.state).toBe("in-place");
    expect(kept?.reason).toMatch(/kept your Docker settings/);

    busy.files.set(
      "/etc/docker/daemon.json",
      '{"live-restore":true,"no-new-privileges":true,"log-driver":"json-file","log-opts":{"max-file":"3","max-size":"10m"}}',
    );
    const same = (await planFor(busy)).steps.find((step) => step.id === "docker-daemon");
    expect(same).toMatchObject({ state: "in-place", reason: "Already set." });
  });

  it("guards every real SSH port with fail2ban, and leaves the user's own sshd jail alone", async () => {
    const fake = new FakeHost();
    fake.sshdBase.port = [22, 2222];
    expect(paramsOf(await planFor(fake), "fail2ban")).toEqual({
      sshPorts: "22 2222",
      install: true,
    });
    fake.packages.set("fail2ban", "1.0.2");
    fake.fail2banActive = true;
    fake.fail2banOwnJail = true;
    const own = (await planFor(fake)).steps.find((step) => step.id === "fail2ban");
    expect(own?.state).toBe("in-place");
    expect(own?.reason).toMatch(/your own settings/);
  });

  it("writes OpsCrew's sshd drop-in even when the settings are already right", async () => {
    const fake = new FakeHost();
    fake.sshdBase.passwordAuthentication = false;
    fake.sshdBase.permitRootLogin = "prohibit-password";
    expect(stateOf(await planFor(fake), "sshd")).toBe("change");
  });

  const directoryCases: [string, (fake: FakeHost) => void, string][] = [
    [
      "sss on the nsswitch passwd line",
      (fake) => {
        fake.nssSources.push("sss");
      },
      "sss in /etc/nsswitch.conf",
    ],
    [
      "pam_ldap",
      (fake) => {
        fake.pamModules.push("pam_ldap");
      },
      "pam_ldap in PAM",
    ],
    [
      "pam_krb5",
      (fake) => {
        fake.pamModules.push("pam_krb5");
      },
      "pam_krb5 in PAM",
    ],
    [
      "an AuthorizedKeysCommand",
      (fake) => {
        fake.sshdBase.authorizedKeysCommand = "/usr/bin/sss_ssh_authorizedkeys %u";
      },
      "sshd's AuthorizedKeysCommand",
    ],
  ];
  it.each(directoryCases)(
    "blocks turning passwords off with directory logins (%s) until chosen",
    async (_what, arrange, named) => {
      const fake = new FakeHost();
      arrange(fake);
      const plan = await planFor(fake);
      expect(codes(plan)).toEqual(["directory-logins"]);
      expect(plan.findings[0]?.message).toContain(named);
      expect(stateOf(plan, "sshd")).toBe("blocked");
      const chosen = planHost(
        await inspectHost(fake),
        desiredFor(fake, { disablePasswords: false }),
        "opscrew provision",
      );
      expect(codes(chosen)).toEqual([]);
      expect(paramsOf(chosen, "sshd")).toMatchObject({ disablePasswords: false });
      expect(chosen.steps.find((step) => step.id === "sshd")?.title).toContain(
        "password logins left as they are (you chose to keep them; users may come from a directory service)",
      );
    },
  );

  it.each([
    "https://gitlab.com/acme/games/shop",
    "https://git.example.com:8443/acme/shop",
    "https://bitbucket.org/acme/shop",
    "https://dev.azure.com/acme/My%20Project/My%20Repo",
  ])("says the pipeline of %s deploys, and names nothing of GitHub", async (repositoryUrl) => {
    const limited = new FakeHost();
    limited.ufwActive = true;
    limited.ufwRules = [{ rule: "allow from 10.0.0.0/8 to any port 22 proto tcp", comment: null }];
    const plan = await planFor(limited, desiredFor(limited, { repositoryUrl }));
    expect(codes(plan)).toEqual([]);
    const reasonOf = (id: string) => plan.steps.find((step) => step.id === id)?.reason;
    expect(reasonOf("deploy-user")).toBe(
      "The repository's pipeline deploys as this non-root user; it gets no password and joins the docker group.",
    );
    expect(reasonOf("deploy-key")).toBe(
      'The pipeline of its repository deploys "shop" as the deploy user with this key.',
    );
    expect(reasonOf("ufw")).toContain(
      "opens it to every address, because the repository's pipeline deploys over SSH from changing addresses.",
    );
    expect(JSON.stringify(plan)).not.toMatch(/github/i);
    // Set up once, no step of a later plan has the text again: nothing to approve.
    await applyApproved(limited, plan);
    const again = await planFor(limited, desiredFor(limited, { repositoryUrl }));
    for (const id of ["deploy-user", "deploy-key", "ufw"])
      expect(stateOf(again, id)).toBe("in-place");
  });

  it.each([
    ["a space that is not escaped", "https://dev.azure.com/acme/My Project/shop"],
    ["an escaped slash", "https://dev.azure.com/acme/web%2Fshop/x"],
    ["an escaped escape", "https://dev.azure.com/acme/My%2520Project/shop"],
    ["an escaped quote", "https://dev.azure.com/acme/web/shop%27"],
    ["an escape on GitHub", "https://github.com/acme/my%20shop"],
  ])("refuses a repository address with %s", async (_, repositoryUrl) => {
    const fake = new FakeHost();
    const error = await rejection(planFor(fake, desiredFor(fake, { repositoryUrl })));
    expect(error.code).toBe("INVALID_INPUT");
  });

  it("counts existing ufw rules for the SSH port, and says when OpsCrew widens a source limit", async () => {
    const limited = new FakeHost();
    limited.ufwActive = true;
    limited.ufwRules = [{ rule: "allow from 10.0.0.0/8 to any port 22 proto tcp", comment: null }];
    const publicPlan = await planFor(limited);
    expect(paramsOf(publicPlan, "ufw")).toMatchObject({ sshRulePorts: "22" });
    expect(publicPlan.steps.find((step) => step.id === "ufw")?.reason).toMatch(
      /only from some addresses .*opens it to every address, because GitHub Actions/,
    );
    // The whole plan of an app on GitHub, to the byte.
    expect(hostPlanHash(publicPlan)).toBe(
      "181b3e2f6419c1c845eda21dd930d390720240bf7803ac60fe84d636dde33c69",
    );
    // Tunnel mode: the user's rule covers SSH, so no world-open rule is added.
    const tunnelPlan = await planFor(limited, tunnelDesired(limited));
    expect(paramsOf(tunnelPlan, "ufw")).toMatchObject({ sshRulePorts: "", webRules: "" });
    expect(stateOf(tunnelPlan, "ufw")).toBe("in-place");

    const rateLimited = new FakeHost();
    rateLimited.ufwActive = true;
    rateLimited.ufwRules = [
      { rule: "limit 22/tcp", comment: null },
      { rule: "allow 80", comment: null },
    ];
    const plan = await planFor(rateLimited);
    expect(paramsOf(plan, "ufw")).toMatchObject({ sshRulePorts: "", webRules: "443/tcp 443/udp" });
    expect(plan.steps.find((step) => step.id === "ufw")?.reason).toMatch(
      /rate-limits SSH on port 22/,
    );
  });

  it("counts SSH's rule on the private network's interface once public SSH is closed", async () => {
    const closed = new FakeHost();
    closed.ufwActive = true;
    closed.ufwRules = [
      { rule: "allow in on wg-opscrew0 to any port 22 proto tcp", comment: "opscrew-network-ssh" },
      { rule: "allow 80/tcp", comment: "opscrew-web" },
      { rule: "allow 443/tcp", comment: "opscrew-web" },
      { rule: "allow 443/udp", comment: "opscrew-web" },
    ];
    // Public SSH open: the interface's rule does not open SSH to everyone, so a public rule is added.
    expect(paramsOf(await planFor(closed), "ufw")).toMatchObject({ sshRulePorts: "22" });
    // Closed: the interface's rule counts, and no public rule comes back.
    const plan = await planFor(closed, { ...desiredFor(closed), publicSsh: false });
    expect(paramsOf(plan, "ufw")).toMatchObject({ sshRulePorts: "", webRules: "" });
    expect(stateOf(plan, "ufw")).toBe("in-place");
    expect(plan.steps.find((step) => step.id === "ufw")?.reason).not.toMatch(/only from some/);
  });

  it("keeps the user's Docker settings given as dockerd flags or with an active Swarm", async () => {
    const flags = new FakeHost();
    flags.packages.set("docker-ce", "5:28.5.1-1");
    flags.packages.set("docker-compose-plugin", "2.39.4");
    flags.packages.set("docker-buildx-plugin", "0.29.1");
    flags.dockerRunning = true;
    flags.dockerdFlags = ["--log-driver=journald"];
    const kept = (await planFor(flags)).steps.find((step) => step.id === "docker-daemon");
    expect(kept).toMatchObject({ state: "in-place" });
    expect(kept?.reason).toMatch(/started with its own settings \(--log-driver\)/);
    flags.dockerdFlags = [];
    flags.swarm = true;
    const swarm = (await planFor(flags)).steps.find((step) => step.id === "docker-daemon");
    expect(swarm).toMatchObject({ state: "in-place" });
    expect(swarm?.reason).toMatch(/Swarm/);
  });

  it("plans the interrupted package installation first", async () => {
    const fake = new FakeHost();
    fake.dpkgInterrupted = true;
    const plan = await planFor(fake);
    expect(plan.steps[0]).toMatchObject({ id: "package-repair", state: "change" });
    await applyApproved(fake, plan);
    expect(fake.dpkgInterrupted).toBe(false);
    expect((await planFor(fake)).steps.some((step) => step.id === "package-repair")).toBe(false);
  });

  it("rewrites the deploy user's keys when another key is there", async () => {
    const fake = new FakeHost();
    await provision(fake);
    const deploy = fake.users.get("deploy");
    deploy?.keys.push("ssh-ed25519 AAAAstale stale");
    const plan = await planFor(fake);
    expect(plan.steps.find((step) => step.id === "deploy-user")?.state).toBe("in-place");
    expect(plan.steps.find((step) => step.id === "deploy-key")).toMatchObject({
      state: "change",
      reason: expect.stringMatching(/exactly the deploy keys of the apps.*any other key/),
    });
    await applyApproved(fake, plan);
    expect(fake.users.get("deploy")?.keys).toEqual([DEPLOY_KEY]);
  });

  it("keeps a rotation's old deploy key beside the new one, and removes it in the next plan", async () => {
    const fake = new FakeHost();
    await provision(fake);
    const next = DEPLOY_KEY.replace("AAAAC3Nz", "AAAAnext");
    const desired = desiredFor(fake, { deploy: { user: "deploy", publicKey: next } });
    const both = planHost(await inspectHost(fake), desired, "opscrew rotate deploy-key", {
      previousDeployKey: DEPLOY_KEY,
    });
    expect(both.steps.find((step) => step.id === "deploy-key")).toMatchObject({
      state: "change",
      reason: expect.stringMatching(/old deploy key stays beside it/),
    });
    await applyApproved(fake, both);
    expect([...(fake.users.get("deploy")?.keys ?? [])].sort()).toEqual([DEPLOY_KEY, next].sort());
    // In place while both are there; the next plan without the old key removes it.
    const again = planHost(await inspectHost(fake), desired, "opscrew rotate deploy-key", {
      previousDeployKey: DEPLOY_KEY,
    });
    expect(stateOf(again, "deploy-key")).toBe("in-place");
    const only = planHost(await inspectHost(fake), desired, "opscrew rotate deploy-key");
    expect(stateOf(only, "deploy-key")).toBe("change");
    await applyApproved(fake, only);
    expect(fake.users.get("deploy")?.keys).toEqual([next]);
    const facts = await inspectHost(fake);
    expect(() =>
      planHost(facts, desired, "opscrew rotate deploy-key", { previousDeployKey: "nope" }),
    ).toThrow(/old deploy key is not a valid public key/);
  });

  it("plans Portainer only when asked, local-only, with a password needed only for a new install", async () => {
    const fake = new FakeHost();
    expect(paramsOf(await planFor(fake), "portainer")).toBeUndefined();
    const plan = await planFor(fake, desiredFor(fake, { portainer: portainerDesired() }));
    expect(paramsOf(plan, "portainer")).toMatchObject({
      version: "2.33.1",
      dir: "/srv/opscrew/portainer",
      runAs: "root",
      needsPassword: true,
    });
    expect(plan.steps.find((step) => step.id === "portainer")?.title).toContain("127.0.0.1:9443");
  });

  it("plans a Docker upgrade from the repository for Docker older than 28, and says containers restart", async () => {
    const fake = new FakeHost();
    fake.packages.set("docker-ce", "5:27.3.1-1~ubuntu.24.04~noble");
    fake.packages.set("docker-compose-plugin", "2.29.7");
    fake.packages.set("docker-buildx-plugin", "0.17.1");
    fake.dockerRunning = true;
    const plan = await planFor(fake);
    const docker = plan.steps.find((step) => step.id === "docker");
    expect(docker?.state).toBe("change");
    expect(docker?.params.action).toBe("upgrade");
    expect(docker?.reason).toMatch(/older than 28.*restart/s);
  });

  it("keeps a Docker 28+ install from the repository in place", async () => {
    const fake = new FakeHost();
    fake.packages.set("docker-ce", "5:28.5.1-1~ubuntu.24.04~noble");
    fake.packages.set("docker-compose-plugin", "2.39.4");
    fake.packages.set("docker-buildx-plugin", "0.29.1");
    fake.dockerRunning = true;
    expect(stateOf(await planFor(fake), "docker")).toBe("in-place");
  });
});

describe("planHost: conflicts block with a plain message and a hint", () => {
  const cases: [
    string,
    (fake: FakeHost) => void,
    string,
    ReturnType<typeof desiredFor> | undefined,
  ][] = [
    [
      "another web server on port 80",
      (fake) => {
        fake.listeners.push({ proto: "tcp", address: "0.0.0.0", port: 80, process: "nginx" });
      },
      "web-ports-in-use",
      undefined,
    ],
    [
      "a container publishing port 443",
      (fake) => {
        fake.packages.set("docker-ce", "5:28.5.1-1");
        fake.packages.set("docker-compose-plugin", "2.39.4");
        fake.packages.set("docker-buildx-plugin", "0.29.1");
        fake.dockerRunning = true;
        fake.containers.push({ name: "traefik", project: "proxy", ports: "0.0.0.0:443->443/tcp" });
        fake.listeners.push({
          proto: "tcp",
          address: "0.0.0.0",
          port: 443,
          process: "docker-proxy",
        });
      },
      "web-ports-in-use",
      undefined,
    ],
    [
      "firewalld",
      (fake) => {
        fake.firewalld = true;
      },
      "other-firewall",
      undefined,
    ],
    [
      "iptables INPUT rules",
      (fake) => {
        fake.iptables =
          "*filter\n:INPUT ACCEPT [0:0]\n-A INPUT -p tcp --dport 22 -j ACCEPT\n-A INPUT -j DROP\nCOMMIT";
      },
      "other-firewall",
      undefined,
    ],
    [
      "Docker from Snap",
      (fake) => {
        fake.snapDocker = true;
      },
      "docker-snap",
      undefined,
    ],
    [
      "Podman",
      (fake) => void fake.packages.set("podman-docker", "4.9.3"),
      "docker-podman",
      undefined,
    ],
    [
      "the distribution's docker.io",
      (fake) => void fake.packages.set("docker.io", "26.1.3"),
      "docker-distro",
      undefined,
    ],
    [
      "a manual Docker install",
      (fake) => {
        fake.strayDocker = true;
      },
      "docker-unknown-install",
      undefined,
    ],
    [
      "the distribution's containerd",
      (fake) => void fake.packages.set("containerd", "1.7.12"),
      "docker-conflicting-packages",
      undefined,
    ],
    [
      "the same app name from another project",
      (fake) =>
        void fake.files.set(
          "/etc/opscrew/apps/shop.json",
          JSON.stringify(
            appRecord({
              app: "shop",
              projectId: "shop-other",
              access: "public",
              hostnames: [],
              services: ["web"],
              memoryMb: 256,
              deployKey: DEPLOY_KEY,
            }),
          ),
        ),
      "app-name-taken",
      undefined,
    ],
    [
      "a damaged app record",
      (fake) => void fake.files.set("/etc/opscrew/apps/blog.json", "{"),
      "app-record-damaged",
      undefined,
    ],
    [
      "a deploy user OpsCrew did not create",
      (fake) =>
        void fake.users.set("deploy", { uid: 1005, password: false, keys: [], groups: ["deploy"] }),
      "deploy-user-exists",
      undefined,
    ],
    [
      "AllowUsers without deploy",
      (fake) => {
        fake.sshdBase.allowUsers = ["alice"];
      },
      "sshd-blocks-deploy",
      undefined,
    ],
    [
      "an existing /srv/data",
      (fake) =>
        void fake.dirs.set("/srv/data", { owner: "root", group: "root", mode: "755", entries: 2 }),
      "runtime-dir-exists",
      undefined,
    ],
    [
      "public services ufw would cut off",
      (fake) => {
        fake.listeners.push(
          { proto: "tcp", address: "0.0.0.0", port: 25565, process: "java" },
          { proto: "udp", address: "0.0.0.0", port: 51820, process: "" },
        );
      },
      "firewall-would-block",
      undefined,
    ],
    [
      "sshd ignoring its drop-in directory",
      (fake) => {
        fake.sshdIncludesDropIns = false;
      },
      "sshd-dropin-ignored",
      undefined,
    ],
  ];

  for (const [what, arrange, code, desired] of cases) {
    it(`${what} → ${code}`, async () => {
      const fake = new FakeHost();
      arrange(fake);
      const plan = await planFor(fake, desired ?? desiredFor(fake));
      expect(codes(plan)).toContain(code);
      const finding = plan.findings.find((item) => item.code === code);
      expect(finding?.message.length).toBeGreaterThan(20);
      expect(finding?.hint.length).toBeGreaterThan(20);
    });
  }

  it("says to run the command that made the plan again, not always opscrew provision", async () => {
    const sudo = new FakeHost({ login: "alice", sudo: "password" });
    const facts = await inspectHost(sudo);
    const hints = (plan: HostPlan) => plan.findings.map((finding) => finding.hint);
    expect(hints(planHost(facts, desiredFor(sudo), "opscrew dns"))).toEqual([
      expect.stringMatching(/, then run opscrew dns again\.$/),
    ]);
    expect(
      hints(
        planTeardown(
          facts,
          {
            deleteData: false,
            app: "shop",
            projectId: SHOP_PROJECT,
            repositoryUrl: SHOP_REPOSITORY,
          },
          "opscrew destroy",
        ),
      ),
    ).toEqual([expect.stringMatching(/, then run opscrew destroy again\.$/)]);
    expect(
      hints(planUndo(facts, { repositoryUrl: SHOP_REPOSITORY }, "opscrew destroy --undo-host")),
    ).toEqual([expect.stringMatching(/, then run opscrew destroy --undo-host again\.$/)]);
    const firewalled = new FakeHost();
    firewalled.firewalld = true;
    const enable = planHost(
      await inspectHost(firewalled),
      desiredFor(firewalled, { portainer: portainerDesired() }),
      "opscrew portainer enable",
    );
    expect(hints(enable)).toEqual([
      expect.stringMatching(/ Then run opscrew portainer enable again after the change\.$/),
    ]);
    expect(JSON.stringify(enable)).not.toContain("opscrew provision");
  });

  it("blocks a Compose project with the app's name that OpsCrew did not deploy", async () => {
    const fake = new FakeHost();
    fake.dockerRunning = true;
    fake.containers.push({ name: "shop-web-1", project: "shop", ports: "", stopped: true });
    expect(codes(await planFor(fake))).toEqual(["compose-project-exists"]);
    const volumes = new FakeHost();
    volumes.dockerRunning = true;
    volumes.volumes.set("shop", 1);
    expect(codes(await planFor(volumes))).toEqual(["compose-project-exists"]);
  });

  it("lets the same app come back after its own teardown kept the data", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    fake.volumes.set("shop", 2);
    await applyApproved(
      fake,
      planTeardown(
        await inspectHost(fake),
        { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
        "opscrew destroy",
      ),
    );
    expect(fake.volumes.get("shop")).toBe(2);
    const plan = await planFor(fake);
    expect(codes(plan)).toEqual([]);
    // The app-record apply checks the project again on the server; here it is OpsCrew's own.
    expect(paramsOf(plan, "app-record")).toMatchObject({ ownProject: true });
  });

  it("marks a fresh server's Compose project as not OpsCrew's own", async () => {
    const fake = new FakeHost();
    expect(paramsOf(await planFor(fake), "app-record")).toEqual({
      app: "shop",
      projectId: "shop-0123456789ab",
      access: "public",
      hostnames: "shop.example.com www.shop.example.com",
      services: "web",
      memoryMb: 512,
      deployKey: DEPLOY_KEY,
      ownProject: false,
    });
  });

  it("refuses to plan while an installed Docker is stopped, unless the server is already ours", async () => {
    const fake = new FakeHost();
    fake.packages.set("docker-ce", "5:28.5.1-1");
    fake.packages.set("docker-compose-plugin", "2.39.4");
    fake.packages.set("docker-buildx-plugin", "0.29.1");
    fake.dockerRunning = false;
    const plan = await planFor(fake);
    expect(codes(plan)).toEqual(["docker-stopped"]);
    expect(plan.findings[0]).toMatchObject({
      message: "Docker is installed but not running, so OpsCrew cannot see its containers.",
      hint: "Start Docker (`sudo systemctl start docker`), then plan again.",
    });
    // Inspection never started it.
    expect(fake.dockerRunning).toBe(false);

    const ours = new FakeHost();
    await provision(ours);
    ours.dockerRunning = false;
    const again = await planFor(ours);
    expect(codes(again)).toEqual([]);
    expect(again.steps.find((step) => step.id === "docker")?.params.action).toBe("start");
  });

  it("needs flock for the automatic undo", async () => {
    const fake = new FakeHost();
    fake.flock = false;
    expect(codes(await planFor(fake))).toEqual(["no-flock"]);
  });

  it("names what listens on the web ports", async () => {
    const fake = new FakeHost();
    fake.listeners.push({ proto: "tcp", address: "0.0.0.0", port: 443, process: "apache2" });
    const plan = await planFor(fake);
    expect(plan.findings[0]?.message).toContain("apache2 on port 443/tcp");
    expect(plan.findings[0]?.hint).toMatch(/Cloudflare Tunnel/);
  });

  it("does not need ports 80/443 in tunnel mode, but needs 18080 free on the server itself", async () => {
    const fake = new FakeHost();
    fake.listeners.push({ proto: "tcp", address: "0.0.0.0", port: 80, process: "nginx" });
    fake.ufwActive = true;
    fake.packages.set("ufw", "0.36.2");
    const plan = await planFor(fake, tunnelDesired(fake));
    expect(codes(plan)).toEqual([]);
    fake.listeners.push({ proto: "tcp", address: "127.0.0.1", port: 18080, process: "node" });
    expect(codes(await planFor(fake, tunnelDesired(fake)))).toEqual(["tunnel-port-in-use"]);
  });

  it("needs sshd on localhost in tunnel mode (the tunnel reaches ssh://localhost:<port>)", async () => {
    const fake = new FakeHost();
    fake.listeners = [{ proto: "tcp", address: "203.0.113.10", port: 22, process: "sshd" }];
    const plan = await planFor(fake, tunnelDesired(fake));
    expect(codes(plan)).toEqual(["sshd-not-local"]);
    expect(plan.findings[0]?.message).toContain("203.0.113.10:22");
    expect(plan.findings[0]?.message).toMatch(/so that GitHub Actions can deploy\.$/);
    const elsewhere = { repositoryUrl: "https://gitlab.com/acme/shop" };
    expect((await planFor(fake, tunnelDesired(fake, elsewhere))).findings[0]?.message).toMatch(
      /so that the repository's pipeline can deploy\.$/,
    );
    // Public mode does not need it.
    expect(codes(await planFor(fake))).toEqual([]);
  });

  it("runs the tunnel connector in public mode for a Portainer subdomain, without tunnel-mode checks", async () => {
    const fake = new FakeHost();
    // sshd only on the public address and 18080 taken: both matter only in tunnel mode.
    fake.listeners = [
      { proto: "tcp", address: "203.0.113.10", port: 22, process: "sshd" },
      { proto: "tcp", address: "127.0.0.1", port: 18080, process: "node" },
    ];
    const desired = desiredFor(fake, {
      tunnel: { compose: TUNNEL_COMPOSE, tunnelId: TUNNEL_ID },
      portainer: portainerDesired(),
    });
    const plan = await planFor(fake, desired);
    expect(codes(plan)).toEqual([]);
    expect(stateOf(plan, "tunnel-connector")).toBe("change");
    expect(paramsOf(plan, "tunnel-connector")).toEqual({
      app: "shop",
      compose: TUNNEL_COMPOSE,
      tunnelId: TUNNEL_ID,
      needsToken: true,
    });
    expect(plan.steps.find((step) => step.id === "tunnel-connector")?.reason).toContain(
      "Portainer's subdomain",
    );
    // Without a tunnel the public-mode plan has no connector step at all.
    expect(stateOf(await planFor(fake, desiredFor(fake)), "tunnel-connector")).toBeUndefined();
  });

  it("keeps the connector in public mode on a re-run, and removes it once no tunnel is planned", async () => {
    const fake = new FakeHost();
    const desired = desiredFor(fake, {
      tunnel: { compose: TUNNEL_COMPOSE, tunnelId: TUNNEL_ID },
      portainer: portainerDesired(),
    });
    await provision(fake, desired, {
      secrets: { tunnelToken: tunnelToken(), portainerPassword: portainerPassword() },
    });
    expect(stateOf(await planFor(fake, desired), "tunnel-connector")).toBe("in-place");
    const without = await planFor(fake, desiredFor(fake, { portainer: portainerDesired() }));
    expect(stateOf(without, "tunnel-connector")).toBe("change");
    expect(paramsOf(without, "tunnel-connector")).toEqual({ remove: true, app: "shop" });
    await applyApproved(fake, without, { secrets: { portainerPassword: portainerPassword() } });
    expect(fake.files.has("/srv/opscrew/cloudflared/shop/compose.yaml")).toBe(false);
    expect(fake.containers.some((container) => container.project === "shop-tunnel")).toBe(false);
  });

  it("needs SSH local forwarding for the Portainer tunnel command", async () => {
    const fake = new FakeHost();
    fake.sshdBase.allowTcpForwarding = "no";
    const plan = await planFor(fake, desiredFor(fake, { portainer: portainerDesired() }));
    expect(codes(plan)).toEqual(["ssh-forwarding-off"]);
    expect(plan.findings[0]?.hint).toContain("Match User deploy");
    expect(stateOf(plan, "portainer")).toBe("blocked");
    // Without Portainer it does not matter.
    expect(codes(await planFor(fake))).toEqual([]);
  });

  it("needs port 9443 free for Portainer", async () => {
    const fake = new FakeHost();
    fake.listeners.push({ proto: "tcp", address: "127.0.0.1", port: 9443, process: "python3" });
    const plan = await planFor(fake, desiredFor(fake, { portainer: portainerDesired() }));
    expect(codes(plan)).toEqual(["portainer-port-in-use"]);
    expect(stateOf(plan, "portainer")).toBe("blocked");
  });

  it("lets OpsCrew's own app keep ports 80/443 on a re-run", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    const plan = await planFor(fake);
    expect(codes(plan)).toEqual([]);
    expect(plan.steps.every((step) => step.state === "in-place")).toBe(true);
  });

  it("never sets AllowUsers or disables root's key login for a root user", async () => {
    const plan = await planFor(new FakeHost());
    expect(JSON.stringify(plan.steps.map((step) => step.params))).not.toMatch(/allow ?users/i);
    expect(paramsOf(plan, "sshd")?.permitRootLogin).not.toBe("no");
  });

  it("refuses inconsistent input", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    expect(() =>
      planHost(facts, desiredFor(fake, { app: "Not An App" }), "opscrew provision"),
    ).toThrow(/not valid/);
    expect(() =>
      planHost(
        facts,
        desiredFor(fake, { deploy: { user: "deploy", publicKey: fakeSecret("private-key-pem") } }),
        "opscrew provision",
      ),
    ).toThrow(/not valid/);
    expect(() =>
      planHost(facts, desiredFor(fake, { access: "tunnel" }), "opscrew provision"),
    ).toThrow(/tunnel/);
    expect(() =>
      planHost(
        facts,
        desiredFor(fake, { admin: { user: "alice", isRoot: false } }),
        "opscrew provision",
      ),
    ).toThrow(/inspected as root/);
  });
});

describe("planTeardown and planUndo", () => {
  it("removes the app's containers, folder and record; data only with deleteData", async () => {
    const fake = new FakeHost();
    await provision(fake, desiredFor(fake, { portainer: portainerDesired() }), {
      secrets: { portainerPassword: "Correct-Horse-Battery-9" },
    });
    deployApp(fake, "shop");
    const facts = await inspectHost(fake);
    const keep = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(keep.purpose).toBe("teardown");
    expect(keep.deleteData).toBe(false);
    expect(keep.steps.map((step) => [step.id, step.state])).toEqual([
      ["app-dirs", "change"],
      ["edge", "change"],
      ["portainer", "change"],
      ["app-record", "change"],
    ]);
    expect(keep.steps[0]?.title).toMatch(/data in \/srv\/data\/shop and Compose volumes stay/);
    expect(paramsOf(keep, "app-record")).toEqual({
      app: "shop",
      keepData: true,
      projectId: "shop-0123456789ab",
    });
    const wipe = planTeardown(
      facts,
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(wipe.steps[0]?.params).toEqual({ app: "shop", deleteData: true });
    expect(paramsOf(wipe, "app-record")).toEqual({
      app: "shop",
      keepData: false,
      projectId: SHOP_PROJECT,
    });
    expect(hostPlanHash(wipe)).not.toBe(hostPlanHash(keep));
    expect(JSON.stringify(keep)).not.toMatch(/docker|deploy-user|sshd|ufw/);
  });

  it("still removes the app by its Compose label and folder when its record is missing", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    fake.containers.push({ name: "grafana", project: "monitoring", ports: "" });
    fake.files.delete("/etc/opscrew/apps/shop.json");
    const facts = await inspectHost(fake);
    expect(facts.apps).toEqual([]);

    const plan = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.app).toBe("shop");
    expect(codes(plan)).toEqual([]);
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["app-dirs", "change"],
      ["edge", "change"],
      // The host record still lists it.
      ["app-record", "change"],
    ]);
    expect(paramsOf(plan, "app-dirs")).toEqual({ app: "shop", deleteData: false });
    await applyApproved(fake, plan);
    expect(fake.containers.map((container) => container.name)).toEqual(["grafana"]);
    expect(fake.dirs.has("/srv/apps/shop")).toBe(false);
    expect(fake.appFiles.size).toBe(0);
    expect(JSON.parse(fake.files.get("/etc/opscrew/host.json") ?? "{}").apps).toEqual([]);
  });

  it("takes the plan's app name when neither its record nor the host record is there", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    fake.files.delete("/etc/opscrew/apps/shop.json");
    fake.files.delete("/etc/opscrew/host.json");
    const facts = await inspectHost(fake);
    const plan = planTeardown(
      facts,
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["app-dirs", "change"],
      ["edge", "change"],
    ]);
    expect(plan.steps[0]?.title).toMatch(/Remove the app "shop".*its data/);
  });

  it("never removes another app's containers: only the named app's project and folders", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    const facts = await inspectHost(fake);
    const other = planTeardown(
      facts,
      { deleteData: true, app: "blog", projectId: "blog-1", repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(codes(other)).toEqual([]);
    // "shop" stays, so the edge and the deploy key of "shop" stay too.
    expect(other.steps.map((step) => [step.id, step.state])).toEqual([["app-dirs", "in-place"]]);
    expect(() =>
      planTeardown(
        facts,
        {
          deleteData: false,
          app: "Not An App",
          projectId: SHOP_PROJECT,
          repositoryUrl: SHOP_REPOSITORY,
        },
        "opscrew destroy",
      ),
    ).toThrow(/lower-case letters/);
  });

  it("refuses to undo the host while the app is still there", async () => {
    const fake = new FakeHost();
    await provision(fake);
    const plan = planUndo(
      await inspectHost(fake),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(codes(plan)).toEqual(["app-still-deployed"]);
  });

  it("reverses only OpsCrew's own changes and leaves Docker installed", async () => {
    const fake = new FakeHost();
    fake.packages.set("ufw", "0.36.2");
    fake.ufwRules = [{ rule: "allow 8080/tcp", comment: null }];
    await provision(fake);
    await removeApp(fake);
    const plan = planUndo(
      await inspectHost(fake),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(codes(plan)).toEqual([]);
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["runtime-dirs", "change"],
      ["unattended-upgrades", "change"],
      ["fail2ban", "change"],
      ["ufw", "change"],
      ["sshd", "change"],
      ["deploy-user", "change"],
      ["docker-daemon", "change"],
      ["docker", "in-place"],
      ["app-record", "change"],
    ]);
    expect(plan.steps.every((step) => step.scope === "shared")).toBe(true);
    // The edge folder went with the last app.
    expect(paramsOf(plan, "runtime-dirs")).toEqual({
      dirs: "/srv/edge /srv/apps /srv/data",
    });
    expect(fake.dirs.has("/srv/edge")).toBe(false);
    expect(paramsOf(plan, "ufw")).toEqual({
      removeRules: "22/tcp 80/tcp 443/tcp 443/udp",
      disable: true,
      removePackage: false,
      defaultIncoming: "deny",
      defaultOutgoing: "allow",
      defaultRouted: "deny",
    });
    // fail2ban was not installed before OpsCrew: it goes again. The service of automatic
    // updates was already enabled, so it stays enabled.
    expect(paramsOf(plan, "fail2ban")).toEqual({ removePackage: true, disableService: false });
    expect(paramsOf(plan, "unattended-upgrades")).toEqual({
      removePackage: false,
      disableService: false,
    });
    expect(plan.steps.find((step) => step.id === "docker")?.reason).toMatch(
      /does not remove Docker/,
    );
  });
});

describe("planHost: the web filter behind Cloudflare's proxy", () => {
  // A few of Cloudflare's published IPv4 ranges (public, not secret).
  const CF = { ipv4: ["173.245.48.0/20", "103.21.244.0/22", "104.16.0.0/13"] };
  const V4 = "103.21.244.0/22 104.16.0.0/13 173.245.48.0/20";
  const filtered = (fake: FakeHost, webFilter = CF) => desiredFor(fake, { webFilter });

  it("keeps every plan without the filter exactly as before (same steps, same hash)", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    // The hashes these fake servers give without the filter (pinned since 013's per-app tunnel
    // connector and the end of /srv/app).
    expect(hostPlanHash(planHost(facts, desiredFor(fake), "opscrew provision"))).toBe(
      "2e67cffa0e3ed4a81ab3bb2413dec7adfb73643f1b948979d4fc5413558df75f",
    );
    expect(hostPlanHash(planHost(facts, tunnelDesired(fake), "opscrew provision"))).toBe(
      "c3c5e497d9d4a5ab892d0426a4e026e27c5ee83902b11a0f9a949ace88d04779",
    );
    const used = new FakeHost();
    await provision(used);
    expect(hostPlanHash(await planFor(used))).toBe(
      "e78d00e243f016ca472bbbf7d68be5a6fc2a01eeb68b0f47d6081c489f347391",
    );
    await removeApp(used);
    expect(
      hostPlanHash(
        planUndo(
          await inspectHost(used),
          { repositoryUrl: SHOP_REPOSITORY },
          "opscrew destroy --undo-host",
        ),
      ),
    ).toBe("f1478d592e0984ba35ec1bd560699c01afbb9380f005ae088fe1dce4cae7fc5a");
  });

  it("a plan without tuning keeps those bytes, whatever the server's settings are (106)", async () => {
    const [fake, used] = [new FakeHost(), new FakeHost()];
    await provision(used);
    for (const [host, hash] of [
      [fake, "2e67cffa0e3ed4a81ab3bb2413dec7adfb73643f1b948979d4fc5413558df75f"],
      [used, "e78d00e243f016ca472bbbf7d68be5a6fc2a01eeb68b0f47d6081c489f347391"],
    ] as const) {
      const { tuning, ...unread } = await inspectHost(host);
      if (tuning === undefined) throw new Error("the look reads the kernel settings");
      const othersToo = {
        ...tuning,
        apps: [{ app: "blog", settings: { "vm.swappiness": "10" } }],
        state: [{ key: "vm.swappiness" as const, before: "60", set: ["10"] }],
      };
      for (const facts of [unread, { ...unread, tuning }, { ...unread, tuning: othersToo }]) {
        const plan = planHost(facts, desiredFor(host), "opscrew provision");
        expect(hostPlanHash(plan)).toBe(hash);
        expect(JSON.stringify(plan)).not.toContain("tuning");
      }
    }
  });

  it("plans the IPv4 filter after ufw, with the ranges sorted, and leaves ufw as it is", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    const plain = planHost(facts, desiredFor(fake), "opscrew provision");
    const plan = planHost(facts, filtered(fake), "opscrew provision");
    expect(plan.steps.map((s) => s.id)).toEqual(
      plain.steps.flatMap((s) => (s.id === "ufw" ? ["ufw", "web-filter"] : [s.id])),
    );
    expect(plan.steps.find((s) => s.id === "ufw")).toEqual(plain.steps.find((s) => s.id === "ufw"));
    const filter = plan.steps.find((s) => s.id === "web-filter");
    expect(filter).toMatchObject({ state: "change", params: { ipv4: V4 } });
    expect(filter?.reason).toMatch(/Cloudflare's 3 IPv4 ranges/);
    expect(filter?.reason).toMatch(/published on IPv4 only/);
    expect(filter?.reason).toMatch(/Docker does not start \(fail closed\)/);
    expect(codes(plan)).toEqual([]);
    // The filter plan of this fake server, pinned (its reason names the unit's nftables drop-in).
    expect(hostPlanHash(plan)).toBe(
      "0ece5112629358fd3b4576195cbfaeeff26f7699f056a09a501fee48ee25a270",
    );
  });

  it("gives the same hash for the same ranges in any order or with duplicates", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    const a = planHost(facts, filtered(fake), "opscrew provision");
    const b = planHost(
      facts,
      filtered(fake, {
        ipv4: ["104.16.0.0/13", "173.245.48.0/20", "103.21.244.0/22", "104.16.0.9/13"],
      }),
      "opscrew provision",
    );
    expect(hostPlanHash(b)).toBe(hostPlanHash(a));
    const c = planHost(
      facts,
      filtered(fake, { ipv4: [...CF.ipv4, "131.0.72.0/22"] }),
      "opscrew provision",
    );
    expect(hostPlanHash(c)).not.toBe(hostPlanHash(a));
  });

  it("refuses ranges that are not IPv4 networks, no range, or a filter in tunnel mode", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    for (const webFilter of [
      { ipv4: [] },
      { ipv4: ["0.0.0.0/33"] },
      { ipv4: ["2400:cb00::/32"] },
      { ipv4: ["1.2.3.0/24; reboot"] },
      { ipv4: CF.ipv4, ipv6: [] },
      { ipv4: CF.ipv4, ipv6: ["173.245.48.0/20"] },
      { ipv4: CF.ipv4, ipv6: ["2400:cb00::/32; reboot"] },
      { ipv4: CF.ipv4, ipv6: ["::/0"] },
    ]) {
      expect(() =>
        planHost(facts, filtered(fake, webFilter as never), "opscrew provision"),
      ).toThrowError(/webFilter/);
    }
    expect(() =>
      planHost(facts, tunnelDesired(fake, { webFilter: CF }), "opscrew provision"),
    ).toThrowError(/only for a site served directly/);
  });

  it("refuses Docker's nftables backend and Docker without iptables, in plain words", async () => {
    const nft = new FakeHost();
    nft.files.set("/etc/docker/daemon.json", '{ "firewall-backend": "nftables" }\n');
    const nftPlan = planHost(await inspectHost(nft), filtered(nft), "opscrew provision");
    expect(codes(nftPlan)).toEqual(["docker-nftables"]);
    expect(stateOf(nftPlan, "web-filter")).toBe("blocked");

    const env = new FakeHost();
    env.dockerdFlags = ["}\nEnvironment=DOCKER_FIREWALL_BACKEND=nftables"];
    expect(codes(planHost(await inspectHost(env), filtered(env), "opscrew provision"))).toEqual([
      "docker-nftables",
    ]);

    const off = new FakeHost();
    off.files.set("/etc/docker/daemon.json", '{ "iptables": false }\n');
    expect(codes(planHost(await inspectHost(off), filtered(off), "opscrew provision"))).toEqual([
      "docker-no-iptables",
    ]);

    // IPv6 settings do not matter: the site is not published on IPv6.
    const v6 = new FakeHost();
    v6.files.set("/etc/docker/daemon.json", '{ "ip6tables": false }\n');
    v6.addresses.push(
      "2: eth0    inet6 2001:db8::20/64 scope global dynamic mngtmpaddr\\       valid_lft 86000sec preferred_lft 14000sec",
    );
    expect(codes(planHost(await inspectHost(v6), filtered(v6), "opscrew provision"))).toEqual([]);
  });

  it("is in place on a re-run, re-applies changed ranges, and keeps the user's DOCKER-USER rules", async () => {
    const fake = new FakeHost();
    fake.web4.dockerUserRules = ["-A DOCKER-USER -s 10.0.0.0/8 -j ACCEPT"];
    await provision(fake, filtered(fake));
    expect(stateOf(await planFor(fake, filtered(fake)), "web-filter")).toBe("in-place");

    const changed = { ipv4: ["104.16.0.0/13", "173.245.48.0/20", "131.0.72.0/22"] };
    const plan = await planFor(fake, filtered(fake, changed));
    const step = plan.steps.find((s) => s.id === "web-filter");
    expect(step?.state).toBe("change");
    expect(step?.reason).toMatch(/1 new range, 1 no longer listed/);
    expect(plan.steps.filter((s) => s.state === "change").map((s) => s.id)).toEqual(["web-filter"]);
    await applyApproved(fake, plan);
    expect(fake.web4.chain).toContain("-A OPSCREW-WEB -s 131.0.72.0/22 -j RETURN");
    expect(fake.web4.dockerUserRules.at(-1)).toBe("-A DOCKER-USER -s 10.0.0.0/8 -j ACCEPT");
    expect(stateOf(await planFor(fake, filtered(fake, changed)), "web-filter")).toBe("in-place");
    // Someone edited OpsCrew's chain: a change again.
    fake.web4.chain = ["-A OPSCREW-WEB -j ACCEPT"];
    expect(stateOf(await planFor(fake, filtered(fake, changed)), "web-filter")).toBe("change");
  });

  it("removes the filter when the site is no longer served behind the proxy, and on undo", async () => {
    const fake = new FakeHost();
    await provision(fake, filtered(fake));
    const dnsOnly = await planFor(fake, desiredFor(fake));
    expect(dnsOnly.steps.find((s) => s.id === "web-filter")).toMatchObject({
      state: "change",
      params: { remove: true },
    });
    await applyApproved(fake, dnsOnly);
    expect(fake.web4.chain).toBeNull();
    expect(fake.files.has("/etc/systemd/system/docker.service.d/opscrew-web-filter.conf")).toBe(
      false,
    );
    expect((await planFor(fake, desiredFor(fake))).steps.some((s) => s.id === "web-filter")).toBe(
      false,
    );

    const undone = new FakeHost();
    await provision(undone, filtered(undone));
    await removeApp(undone);
    const undo = planUndo(
      await inspectHost(undone),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(undo.steps.map((s) => s.id)).toContain("web-filter");
    await applyApproved(undone, undo);
    expect(undone.web4.chain).toBeNull();
    expect(undone.files.has("/usr/local/sbin/opscrew-web-filter")).toBe(false);
  });

  it("with IPv6 ranges (behind the proxy without IPv4): sorted, the table in the plan, in place on a re-run", async () => {
    const fake = new FakeHost();
    const both = {
      ipv4: CF.ipv4,
      ipv6: ["2606:4700::/32", "2400:CB00::/32", "2400:cb00:0::/32"],
    };
    const plan = await planFor(fake, filtered(fake, both));
    expect(codes(plan)).toEqual([]);
    const step = plan.steps.find((s) => s.id === "web-filter");
    expect(step).toMatchObject({
      state: "change",
      title:
        "Let only Cloudflare reach the web ports (a filter in Docker's DOCKER-USER chain for IPv4, OpsCrew's nftables table inet opscrew-web for IPv6)",
      params: { ipv4: V4, ipv6: "2400:cb00::/32 2606:4700::/32" },
    });
    expect(step?.reason).toMatch(/Cloudflare's 3 IPv4 ranges and 2 IPv6 ranges/);
    expect(step?.reason).toMatch(/nftables table inet opscrew-web/);
    expect(step?.reason).toMatch(/Docker does not start \(fail closed\)/);
    expect(step?.reason).not.toMatch(/IPv4 only/);
    // The same ranges in another order give the same plan; the IPv4 filter alone another one.
    const reversed = { ...both, ipv6: [...both.ipv6].reverse() };
    expect(hostPlanHash(await planFor(fake, filtered(fake, reversed)))).toBe(hostPlanHash(plan));
    expect(hostPlanHash(await planFor(fake, filtered(fake)))).not.toBe(hostPlanHash(plan));

    await applyApproved(fake, plan);
    expect(stateOf(await planFor(fake, filtered(fake, both)), "web-filter")).toBe("in-place");
    // Dropping IPv6 rewrites the script (it no longer loads the table at boot).
    expect(stateOf(await planFor(fake, filtered(fake)), "web-filter")).toBe("change");
    // The removal deletes the table too.
    const dnsOnly = await planFor(fake, desiredFor(fake));
    expect(dnsOnly.steps.find((s) => s.id === "web-filter")?.reason).toContain(
      "its nftables table inet opscrew-web when there is one",
    );
  });

  const BOTH = { ipv4: CF.ipv4, ipv6: ["2400:cb00::/32", "2606:4700::/32"] };
  const NFT_DROP_IN = "/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf";

  it("with IPv6: a flushed or edited table is a change (the inspection's hash), and the drop-in is checked", async () => {
    const fake = new FakeHost();
    await applyApproved(fake, await planFor(fake, filtered(fake, BOTH)));
    expect(
      fake.files.get("/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf"),
    ).toContain("PartOf=nftables.service");
    const inPlace = await planFor(fake, filtered(fake, BOTH));
    expect(stateOf(inPlace, "web-filter")).toBe("in-place");
    const table = fake.web6;
    // Someone flushed (or edited) OpsCrew's table: the other files and rules are as they were.
    fake.web6 = "0".repeat(64);
    const flushed = await planFor(fake, filtered(fake, BOTH));
    const step = flushed.steps.find((s) => s.id === "web-filter");
    expect(step?.state).toBe("change");
    expect(step?.reason).toContain(
      "OpsCrew's nftables table inet opscrew-web is not as OpsCrew set it up (missing, flushed or changed); it is loaded again.",
    );
    expect(flushed.steps.filter((s) => s.state === "change").map((s) => s.id)).toEqual([
      "web-filter",
    ]);
    // The table deleted: a change too; the apply loads it again.
    fake.web6 = null;
    const deleted = await planFor(fake, filtered(fake, BOTH));
    expect(stateOf(deleted, "web-filter")).toBe("change");
    await applyApproved(fake, deleted);
    expect(fake.web6).toBe(table);
    // The drop-in gone or changed: a change.
    fake.files.delete("/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf");
    expect(stateOf(await planFor(fake, filtered(fake, BOTH)), "web-filter")).toBe("change");
  });

  const FOLLOWS_NFTABLES =
    "nftables.service flushes every table when it stops, restarts or reloads (with iptables-nft, iptables' rules too), so opscrew-web-filter.service follows it (a drop-in) and installs the filter again; restarting or reloading nftables.service restarts Docker too, so its own rules come back, and stopping it stops Docker.";

  it("in both modes: the reason says the filter follows nftables.service, and Docker with it", async () => {
    const fake = new FakeHost();
    const reason = (await planFor(fake, filtered(fake, BOTH))).steps.find(
      (s) => s.id === "web-filter",
    )?.reason;
    expect(reason).toContain(FOLLOWS_NFTABLES);
    expect(reason).not.toContain("installs nftables");
    expect(
      (await planFor(fake, filtered(fake))).steps.find((s) => s.id === "web-filter")?.reason,
    ).toContain(FOLLOWS_NFTABLES);
  });

  it("IPv4 alone: the unit's nftables drop-in is written and checked, the same file as with IPv6", async () => {
    const fake = new FakeHost();
    await provision(fake, filtered(fake));
    const dropIn = fake.files.get(NFT_DROP_IN);
    expect(dropIn).toContain("PartOf=nftables.service\nReloadPropagatedFrom=nftables.service\n");
    expect(stateOf(await planFor(fake, filtered(fake)), "web-filter")).toBe("in-place");
    // A filter set up before the drop-in (or with it removed): one change, which writes it.
    fake.files.delete(NFT_DROP_IN);
    const plan = await planFor(fake, filtered(fake));
    expect(plan.steps.filter((s) => s.state === "change").map((s) => s.id)).toEqual(["web-filter"]);
    expect(paramsOf(plan, "web-filter")).toEqual({ ipv4: V4 });
    await applyApproved(fake, plan);
    expect(fake.files.get(NFT_DROP_IN)).toBe(dropIn);
    expect(stateOf(await planFor(fake, filtered(fake)), "web-filter")).toBe("in-place");
    // An older OpsCrew's drop-in, which did not reset Docker's count of starts: one change too.
    const reset = "ExecReload=-/bin/systemctl reset-failed docker.service\n";
    expect(dropIn).toContain(reset);
    fake.files.set(NFT_DROP_IN, (dropIn ?? "").replace(reset, ""));
    const older = await planFor(fake, filtered(fake));
    expect(older.steps.filter((s) => s.state === "change").map((s) => s.id)).toEqual([
      "web-filter",
    ]);
    expect(older.steps.find((s) => s.id === "web-filter")?.reason).toContain(
      "The drop-in there is an older OpsCrew's or was edited, so it is written again",
    );
    await applyApproved(fake, older);
    expect(fake.files.get(NFT_DROP_IN)).toBe(dropIn);
    // With IPv6 the drop-in stays the same file.
    await applyApproved(fake, await planFor(fake, filtered(fake, BOTH)));
    expect(fake.files.get(NFT_DROP_IN)).toBe(dropIn);
  });

  it("proxied IPv6 back to IPv4: the plan removes the table, keeps the drop-in, then is in place", async () => {
    const fake = new FakeHost();
    await applyApproved(fake, await planFor(fake, filtered(fake, BOTH)));
    const back = await planFor(fake, filtered(fake));
    const step = back.steps.find((s) => s.id === "web-filter");
    expect(step).toMatchObject({ state: "change", params: { ipv4: V4, removeIpv6: true } });
    expect(step?.reason).toContain(
      "The site is no longer published on IPv6, so OpsCrew's nftables table inet opscrew-web is removed.",
    );
    await applyApproved(fake, back);
    expect(fake.web6).toBeNull();
    expect(fake.files.has(NFT_DROP_IN)).toBe(true);
    const again = await planFor(fake, filtered(fake));
    expect(again.steps.find((s) => s.id === "web-filter")).toMatchObject({
      state: "in-place",
      params: { ipv4: V4 },
    });
    expect(again.steps.find((s) => s.id === "web-filter")?.params).not.toHaveProperty("removeIpv6");
    // A table left alone (no drop-in) goes the same way.
    fake.web6 = "0".repeat(64);
    fake.files.delete(NFT_DROP_IN);
    expect(
      (await planFor(fake, filtered(fake))).steps.find((s) => s.id === "web-filter")?.params,
    ).toEqual({ ipv4: V4, removeIpv6: true });
  });

  /** The edge before its next deploy: docker-proxy still listens on IPv6 on 80 and 443. */
  const edgeOnIpv6 = (fake: FakeHost) => {
    fake.containers.push({
      name: "opscrew-edge-caddy-1",
      project: "opscrew-edge",
      ports: "0.0.0.0:80->80/tcp, [::]:80->80/tcp, 0.0.0.0:443->443/tcp, [::]:443->443/tcp",
    });
    for (const address of ["0.0.0.0", "[::]"]) {
      for (const port of [80, 443]) {
        fake.listeners.push({ proto: "tcp", address, port, process: "docker-proxy" });
      }
    }
  };
  const IPV6_WEB = (l: { address: string; port: number }) =>
    l.address === "[::]" && (l.port === 80 || l.port === 443);

  it("proxied IPv6 back to IPv4: the IPv6 filter stays while the edge still listens on IPv6, the next run after the deploy removes the table", async () => {
    const fake = new FakeHost();
    await applyApproved(fake, await planFor(fake, filtered(fake, BOTH)));
    expect(fake.dockerRunning).toBe(true);
    edgeOnIpv6(fake);
    const script = fake.files.get("/usr/local/sbin/opscrew-web-filter");
    const table = fake.web6;
    // The switch to IPv4: the edge has not been deployed again yet, so nothing changes.
    const kept = await planFor(fake, filtered(fake));
    const step = kept.steps.find((s) => s.id === "web-filter");
    expect(step).toMatchObject({ state: "in-place", params: { ipv4: V4 } });
    expect(step?.reason).toBe(
      "Already set. OpsCrew's nftables table inet opscrew-web stays while something still listens on IPv6 on port 80 or 443 (the edge, until its next deploy binds it to IPv4 alone); the next run after that removes it.",
    );
    expect(codes(kept)).toEqual([]);
    await applyApproved(fake, kept);
    expect(fake.web6).toBe(table);
    expect(fake.files.get("/usr/local/sbin/opscrew-web-filter")).toBe(script);
    // A socket on both families (`*`) counts too; one on loopback does not.
    fake.listeners = fake.listeners.filter((l) => !IPV6_WEB(l));
    fake.listeners.push({ proto: "tcp", address: "*", port: 443, process: "caddy" });
    expect(stateOf(await planFor(fake, filtered(fake)), "web-filter")).toBe("in-place");
    fake.listeners = fake.listeners.filter((l) => l.address !== "*");
    fake.listeners.push({ proto: "tcp", address: "[::1]", port: 443, process: "caddy" });
    expect(paramsOf(await planFor(fake, filtered(fake)), "web-filter")).toEqual({
      ipv4: V4,
      removeIpv6: true,
    });
    fake.listeners = fake.listeners.filter((l) => l.address !== "[::1]");

    // Cloudflare's IPv4 list changed meanwhile: the IPv4 script is written, the table stays.
    fake.listeners.push({ proto: "tcp", address: "[::]", port: 80, process: "docker-proxy" });
    const changed = { ipv4: [...CF.ipv4, "131.0.72.0/22"] };
    const rewrite = await planFor(fake, filtered(fake, changed));
    const rewritten = rewrite.steps.find((s) => s.id === "web-filter");
    expect(rewritten).toMatchObject({ state: "change" });
    expect(rewritten?.params).not.toHaveProperty("removeIpv6");
    expect(rewritten?.reason).toContain(
      "OpsCrew's nftables table inet opscrew-web stays while something still listens on IPv6 on port 80 or 443 (the edge, until its next deploy binds it to IPv4 alone); the next run after that removes it.",
    );
    await applyApproved(fake, rewrite);
    expect(fake.web6).toBe(table);
    expect(stateOf(await planFor(fake, filtered(fake, changed)), "web-filter")).toBe("in-place");

    // The deploy bound the edge to IPv4 alone: the next run removes the table.
    fake.listeners = fake.listeners.filter((l) => !IPV6_WEB(l));
    const after = await planFor(fake, filtered(fake, changed));
    expect(after.steps.find((s) => s.id === "web-filter")).toMatchObject({
      state: "change",
      params: { removeIpv6: true },
    });
    await applyApproved(fake, after);
    expect(fake.web6).toBeNull();
    expect(stateOf(await planFor(fake, filtered(fake, changed)), "web-filter")).toBe("in-place");
  });

  it("with IPv6 and no nft: nftables is installed first (before any change), never a failure mid-apply", async () => {
    const fake = new FakeHost();
    fake.nftInstalled = false;
    const plan = await planFor(fake, filtered(fake, BOTH));
    const step = plan.steps.find((s) => s.id === "web-filter");
    expect(step).toMatchObject({ state: "change", params: { install: "nftables" } });
    expect(step?.reason).toMatch(/^OpsCrew installs nftables \(the nft command\) first\. /);
    expect(codes(plan)).toEqual([]);
    await applyApproved(fake, plan);
    expect(fake.nftInstalled).toBe(true);
    expect(stateOf(await planFor(fake, filtered(fake, BOTH)), "web-filter")).toBe("in-place");
    // IPv4 alone never needs nft.
    const v4 = new FakeHost();
    v4.nftInstalled = false;
    expect(
      (await planFor(v4, filtered(v4))).steps.find((s) => s.id === "web-filter")?.params,
    ).toEqual({ ipv4: V4 });
  });

  it("with IPv6: the removal and the undo delete the table and the drop-in", async () => {
    const fake = new FakeHost();
    await applyApproved(fake, await planFor(fake, filtered(fake, BOTH)));
    await applyApproved(fake, await planFor(fake, desiredFor(fake)));
    expect(fake.web6).toBeNull();
    expect(fake.files.has("/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf")).toBe(
      false,
    );
    expect((await planFor(fake, desiredFor(fake))).steps.some((s) => s.id === "web-filter")).toBe(
      false,
    );
    const undone = new FakeHost();
    await provision(undone, filtered(undone, BOTH));
    await removeApp(undone);
    const undo = planUndo(
      await inspectHost(undone),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(undo.steps.map((s) => s.id)).toContain("web-filter");
    await applyApproved(undone, undo);
    expect(undone.web6).toBeNull();
    expect(undone.files.has("/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf")).toBe(
      false,
    );
  });
});

describe("planHost: IPv6 forwarding for Docker's networks", () => {
  const wants = { ipv6Forwarding: true as const };
  const stepIn = (plan: HostPlan) => plan.steps.find((item) => item.id === "ipv6-forwarding");

  it("is a shared step that says what Docker changes on the whole server, and only allows it", async () => {
    const fake = new FakeHost();
    fake.ipv6 = { route: true, forwarding: false };
    const plan = await planFor(fake, desiredFor(fake, wants));
    expect(stepIn(plan)).toMatchObject({ state: "change", scope: "shared" });
    expect(stepIn(plan)?.reason).toContain("IPv6 forwarding goes on for the whole server");
    expect(stepIn(plan)?.reason).toContain("ip6tables' FORWARD chain becomes DROP");
    expect(stepIn(plan)?.reason).toContain("declined, none of its steps run");
    await applyApproved(fake, plan);
    expect(fake.files.has("/var/lib/opscrew-ipv6")).toBe(true);
    expect(stepIn(await planFor(fake, desiredFor(fake, wants)))?.state).toBe("in-place");
  });

  it("changes nothing where forwarding is already on", async () => {
    const fake = new FakeHost();
    fake.ipv6 = { route: true, forwarding: true };
    const plan = await planFor(fake, desiredFor(fake, wants));
    expect(stepIn(plan)).toMatchObject({
      state: "in-place",
      reason: "IPv6 forwarding is already on.",
    });
  });

  it("is no step on a server without IPv6 to the internet, nor for an app that needs none", async () => {
    const fake = new FakeHost();
    expect(stepIn(await planFor(fake, desiredFor(fake, wants)))).toBeUndefined();
    fake.ipv6 = { route: true, forwarding: false };
    expect(stepIn(await planFor(fake, desiredFor(fake)))).toBeUndefined();
  });

  it("is taken back with the host", async () => {
    const fake = new FakeHost();
    fake.ipv6 = { route: true, forwarding: false };
    await provision(fake, desiredFor(fake, wants));
    await removeApp(fake);
    const undo = planUndo(
      await inspectHost(fake),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(stepIn(undo)?.reason).toContain("Removes /var/lib/opscrew-ipv6");
    await applyApproved(fake, undo, { command: "opscrew destroy --undo-host" });
    expect(fake.files.has("/var/lib/opscrew-ipv6")).toBe(false);
  });
});

describe("planHost: the kernel settings the app's services need", () => {
  const sysctl = { "vm.max_map_count": "262144" };

  it("raises vm.max_map_count through a shared step, approved with the plan, and records the old value", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake, desiredFor(fake, { sysctl }));
    const step = plan.steps.find((item) => item.id === "sysctl");
    expect(step).toMatchObject({
      title: "Raise the kernel setting vm.max_map_count to at least 262144",
      state: "change",
      scope: "shared",
      params: { settings: "vm.max_map_count=262144" },
    });
    expect(step?.reason).toContain("/etc/sysctl.d/90-opscrew.conf");
    // A different minimum is a different plan, so a new approval.
    const other = await planFor(
      fake,
      desiredFor(fake, { sysctl: { "vm.max_map_count": "524288" } }),
    );
    expect(hostPlanHash(other)).not.toBe(hostPlanHash(plan));

    await applyApproved(fake, plan);
    expect(fake.sysctl.get("vm.max_map_count")).toBe(262144);
    const record = JSON.parse(fake.files.get("/etc/opscrew/host.json") ?? "{}");
    expect(
      record.changes.find((entry: { step: string }) => entry.step === "sysctl")?.previous,
    ).toEqual({ values: "vm.max_map_count=65530" });
    expect(stateOf(await planFor(fake, desiredFor(fake, { sysctl })), "sysctl")).toBe("in-place");
  });

  it("keeps a higher value the server already uses, and says so", async () => {
    const fake = new FakeHost();
    fake.sysctl.set("vm.max_map_count", 1048576);
    const plan = await planFor(fake, desiredFor(fake, { sysctl }));
    expect(plan.steps.find((item) => item.id === "sysctl")?.reason).toContain(
      "The server already uses vm.max_map_count = 1048576, which stays.",
    );
    await applyApproved(fake, plan);
    expect(fake.sysctl.get("vm.max_map_count")).toBe(1048576);
    expect(fake.files.get("/etc/sysctl.d/90-opscrew.conf")).toContain("vm.max_map_count = 1048576");
  });

  it("has no step for an app without such services, and refuses a setting it does not know", async () => {
    const fake = new FakeHost();
    expect(stateOf(await planFor(fake), "sysctl")).toBeUndefined();
    await expect(
      planFor(fake, desiredFor(fake, { sysctl: { "kernel.panic": "1" } as never })),
    ).rejects.toThrow("The settings for this server are not valid (sysctl");
  });

  it("is undone with the host: OpsCrew's file goes and the old value comes back", async () => {
    const fake = new FakeHost();
    await provision(fake, desiredFor(fake, { sysctl }));
    await removeApp(fake);
    const plan = planUndo(
      await inspectHost(fake),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(plan.steps.find((step) => step.id === "sysctl")).toMatchObject({
      title:
        "Remove OpsCrew's kernel settings (/etc/sysctl.d/90-opscrew.conf) and put back vm.max_map_count = 65530",
      params: { restore: "vm.max_map_count=65530" },
    });
    await applyApproved(fake, plan, { command: "opscrew destroy --undo-host" });
    expect(fake.files.has("/etc/sysctl.d/90-opscrew.conf")).toBe(false);
    expect(fake.sysctl.get("vm.max_map_count")).toBe(65530);
  });
});
