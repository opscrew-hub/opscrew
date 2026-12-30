/**
 * The add-on images earlier releases of OpsCrew pinned. An add-on stays on the version `plan.yaml`
 * recorded when it was turned on, so one from before a pin moved is still rendered by the digest it
 * was installed with. When an add-on's image in `pins.ts` moves to another version, add the one
 * before it here (docs/releasing.md, "Refresh the pins"). Nothing looks for newer ones of these.
 */
export const EARLIER_ADDON_PINS: readonly string[] = [
  "portainer/portainer-ce:2.45.2@sha256:03f94a406496dc84d37b552795fc424ccad8d0d7200353b6a82915f6e8f73ab0",
  "henrygd/beszel:0.21.1@sha256:8514a69d9bbbcb74f371a3205561ee231fc0289739cea64e8131f341d695b770",
  "henrygd/beszel-agent:0.21.1@sha256:cb6868012964d7a68debaa2c84bb72285e5f08531e81f506bd4c493bf052e41c",
  "grafana/alloy:v1.21.2@sha256:89a5a320168387336b9ac3c850609c3ba7757eadd4ae5f1d819deb35e9854b18",
  "grafana/loki:3.7.9@sha256:0db216b630ae1f348a1584c67f3cead8b4c1fc839169a39501db664744158e28",
  "grafana/grafana:13.3.0@sha256:488984b716c0862639f91a698adbe2862677a5a07bad42da5f03f3030883b205",
  "ghcr.io/juanfont/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0",
];
