/**
 * HTTPS of Nginx and OpenLiteSpeed on a real Swarm (feature 113, T11326; FR-11319), from the first
 * `docker stack deploy` on: with a Cloudflare Origin Certificate, which only Cloudflare's client
 * certificate opens, and with one certbot gets from Pebble, Let's Encrypt's test server, which checks
 * the challenge on port 80. The Swarm is a container of its own, never this computer's Docker. Runs
 * only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { PORTAINER_STACK_VARIABLES } from "../portainer-target/stack";
import { siteHosts } from "../runtime";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type DindSwarm, dindSwarm, leaks, MINUTES, until } from "./__fixtures__/dind";
import { SWARM_EDGE_TLS_DIR, SWARM_NGINX_TLS_DIR } from "./edge";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping HTTPS of a Swarm's web servers: ${reason}`);

const STACK = "opscrew-shop";
const TLS = "/srv/tls";

/** Makes an origin certificate and a client certificate, each signed by a CA of its own. */
const MAKE_CERTIFICATES = `set -eu
cd ${TLS}
ca() { openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$1" -keyout $1.key -out $1.pem 2>/dev/null; }
leaf() {
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout $2.key -out $2.csr 2>/dev/null
  printf 'subjectAltName=DNS:%s\\n' "$2" > $2.ext
  openssl x509 -req -in $2.csr -CA $1.pem -CAkey $1.key -CAcreateserial -days 2 -extfile $2.ext -out $2.pem 2>/dev/null
}
ca origin-ca
ca pull-ca
leaf origin-ca shop.example.com
leaf pull-ca cloudflare
ca other-ca
leaf other-ca stranger
chmod 0644 *.key
`;

describe.skipIf(Boolean(reason)).each(["nginx", "openlitespeed"] as const)(
  "HTTPS of %s on a real Swarm",
  (edge) => {
    let swarm: DindSwarm;
    let address: string;
    const service = `${STACK}_${edge}`;
    const base = portainerTestPlan({ web: { mode: "caddy" }, proxied: false });
    const plan: DeployPlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true, edge },
      deploy: { ...base.deploy, snapshots: false },
    });
    const hosts = siteHosts(plan);
    const host = hosts[0] ?? "";

    beforeAll(async () => {
      swarm = await dindSwarm();
      swarm.buildApp();
      address = swarm.manager.run("hostname -i").split(/\s+/)[0] ?? "";
      swarm.manager.run(`mkdir -p ${TLS}`);
      swarm.manager.run(`docker pull --quiet ${IMAGES.curl.ref}`);
      swarm.manager.run("sh", MAKE_CERTIFICATES);
    }, 10 * MINUTES);
    afterAll(() => swarm?.remove());

    /** What curl prints for the site, or its error, with `options`. */
    const curl = (options: string, url = `https://${host}/`) =>
      swarm.manager.run(
        `docker run --rm --network host --volume ${TLS}:/tls:ro ${IMAGES.curl.ref} -sS --max-time 10 --resolve ${host}:443:127.0.0.1 --resolve ${host}:80:127.0.0.1 ${options} ${url} 2>&1 || true`,
      );
    const appAnswers = (said: string) =>
      swarm.containers(`${STACK}_app`).some(({ id }) => said.startsWith(id));
    const inside = (command: string) =>
      swarm.manager.run(`docker exec ${swarm.containers(service)[0]?.id} sh -c '${command}'`);
    /** That the web server never failed: one task since the first deploy, and it runs. */
    const neverFailed = () =>
      expect(
        swarm.manager
          .run(`docker service ps --format '{{.CurrentState}} {{.Error}}' ${service}`)
          .split("\n"),
        swarm.manager.run(`docker service logs --raw --tail 60 ${service} 2>&1 || true`),
      ).toEqual([expect.stringMatching(/^Running /)]);

    it(
      "serves the origin certificate only to a client with Cloudflare's, and keeps its key to itself",
      async () => {
        const pem = swarm.manager.run(
          `cd ${TLS} && cat shop.example.com.pem shop.example.com.key pull-ca.pem`,
        );
        const value = Buffer.from(`${pem}\n`).toString("base64");
        swarm.deploy(
          plan,
          { [PORTAINER_STACK_VARIABLES.originTls]: value },
          { context: { originTls: { hostnames: hosts } } },
        );
        await swarm.up(`${STACK}_app`);
        await swarm.up(service);
        const trusted = "--cacert /tls/origin-ca.pem";
        const as = (who: string) => `--cert /tls/${who}.pem --key /tls/${who}.key`;
        await until("the site", () => appAnswers(curl(`${trusted} ${as("cloudflare")}`)), 60);
        for (const other of ["", as("stranger")]) {
          const said = curl(`${trusted} ${other}`);
          expect(appAnswers(said), said).toBe(false);
        }
        expect(curl("--head", `http://${host}/`)).toMatch(/308[\s\S]*location: https:/i);
        neverFailed();

        const folder = edge === "nginx" ? SWARM_NGINX_TLS_DIR : SWARM_EDGE_TLS_DIR;
        // OpenLiteSpeed reads its certificate as root, before it becomes `nobody`.
        const user = edge === "nginx" ? "101" : "0";
        expect(inside(`stat -c "%a %u" ${folder}/origin.key`)).toBe(`600 ${user}`);
        if (edge === "nginx") {
          expect(inside(`stat -c "%a %u" ${folder}`)).toBe(`700 ${user}`);
          // Nginx itself no longer has it in its environment.
          expect(
            inside(`grep -c ${PORTAINER_STACK_VARIABLES.originTls} /proc/1/environ || true`),
          ).toBe("0");
        }
        const line = pem.split("PRIVATE KEY-----")[1]?.split("\n")[1] ?? "";
        expect(line).toMatch(/^[\w+/]{64}$/);
        expect(leaks(swarm, service, line, value)).toEqual([]);
        if (edge === "openlitespeed") {
          // Why its first check is tried again: `app` may have no address yet when it starts.
          const checked = inside(
            "cp /usr/local/lsws/conf/app.vhconf /tmp/v && sed -i s/app:/no-such-host:/ /usr/local/lsws/conf/app.vhconf && { /usr/local/lsws/bin/openlitespeed -t 2>&1; echo said=$?; cp /tmp/v /usr/local/lsws/conf/app.vhconf; }",
          );
          expect(Number(/said=(\d+)$/.exec(checked)?.[1]), checked).toBeGreaterThan(1);
        }
        await swarm.removeStack(STACK);
      },
      15 * MINUTES,
    );

    it(
      "gets its first certificate through the web server that waits for it, and serves it",
      async () => {
        const config = {
          pebble: {
            listenAddress: "0.0.0.0:14000",
            managementListenAddress: "0.0.0.0:15000",
            certificate: "test/certs/localhost/cert.pem",
            privateKey: "test/certs/localhost/key.pem",
            httpPort: 80,
            tlsPort: 443,
            ocspResponderURL: "",
            externalAccountBindingRequired: false,
            keyAlgorithm: "ecdsa",
            profiles: { default: { description: "Test", validityPeriod: 7_776_000 } },
          },
        };
        swarm.manager.run("cat > /srv/pebble.json", JSON.stringify(config));
        // Pebble really asks the site for the challenge: its hostnames are this Swarm's node here.
        swarm.manager.run(
          `docker run --detach --name pebble --network host ${hosts.map((name) => `--add-host ${name}:${address}`).join(" ")} --env PEBBLE_WFE_NONCEREJECT=0 --volume /srv/pebble.json:/opscrew.json:ro ${IMAGES.pebble.ref} -config /opscrew.json`,
        );
        const real = "certbot certonly ";
        swarm.deploy(
          plan,
          {},
          {
            edit(file) {
              expect(file.split(real)).toHaveLength(2);
              return file.replace(
                real,
                `${real}--server https://${address}:14000/dir --no-verify-ssl `,
              );
            },
          },
        );
        await swarm.up(`${STACK}_app`);
        await swarm.up(service);
        const state = () =>
          [
            swarm.manager.run(`docker service logs --raw --tail 40 ${STACK}_certbot 2>&1 || true`),
            swarm.manager.run("docker logs --tail 30 pebble 2>&1 || true"),
            curl("-k -v"),
          ].join("\n");
        await until(
          "the site with certbot's certificate",
          () => {
            const said = curl("-k -v");
            return /issuer: .*Pebble/i.test(said) && /HTTP\/2 200/.test(said);
          },
          180,
          state,
        );
        expect(appAnswers(curl("-k"))).toBe(true);
        neverFailed();
        const log = swarm.manager.run(`docker service logs --raw ${STACK}_certbot 2>&1`);
        expect(log).toContain("Successfully received certificate");
        expect(log).not.toMatch(/some challenges have failed/i);
        if (edge === "nginx") {
          expect(inside('stat -c "%a %u" /etc/letsencrypt/opscrew-edge.pem')).toBe("600 101");
        }

        // A renewal reaches the site without anyone's help.
        const served = () =>
          swarm.manager.run(
            `docker run --rm --network host ${IMAGES.nodeAlpine.ref} node -e "require('tls').connect({host:'127.0.0.1',port:443,servername:'${host}',rejectUnauthorized:false},function(){console.log(this.getPeerCertificate().fingerprint256);this.end()})"`,
          );
        const before = served();
        const certbot = swarm.containers(`${STACK}_certbot`)[0]?.id;
        swarm.manager.run(
          `docker exec ${certbot} certbot renew --force-renewal --config-dir /etc/letsencrypt --work-dir /tmp/certbot/work --logs-dir /tmp/certbot/logs --no-random-sleep-on-renew --no-verify-ssl`,
        );
        await until("the renewed certificate", () => served() !== before, 60, state);
        neverFailed();
        await swarm.removeStack(STACK);
      },
      15 * MINUTES,
    );
  },
);
