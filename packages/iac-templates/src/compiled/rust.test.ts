import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderDockerAssets } from "../docker";
import { IMAGES, TOOLS } from "../pins";
import { CARGO_CHEF_VERSION } from "./images";
import { rustDockerfile } from "./rust";

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "ledger",
    languages: ["rust"],
    packageManager: "none",
    frameworks: [{ name: "axum", version: "0.8.0", path: "." }],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { rust: "1.98" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 8080,
    ...overrides,
  };
}

describe("rustDockerfile (T8805)", () => {
  it("renders a cargo-chef multi-stage build onto distroless/cc-debian12:nonroot", () => {
    const out = rustDockerfile(facts(), {
      app: {
        hasCargoToml: true,
        packageName: "ledger",
        binaryNames: ["ledger-server"],
        frameworks: ["axum"],
        rustVersion: "1.98",
      },
      port: 8080,
      planFile: "opscrew/plan.yaml",
    });

    expect(out).toContain(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    expect(out).toContain(`FROM ${IMAGES.cargoChef.ref} AS chef`);
    expect(out).toContain("FROM chef AS planner");
    expect(out).toContain(
      "RUN if [ -f Cargo.lock ]; then echo 1 > /src/.opscrew-locked; else echo 0 > /src/.opscrew-locked; fi && cargo chef prepare --recipe-path recipe.json",
    );
    expect(out).toContain("FROM chef AS builder");
    expect(out).toContain("ENV CARGO_PROFILE_RELEASE_STRIP=symbols");
    expect(out).toContain("RUN cargo chef cook --release --recipe-path recipe.json");
    expect(out).toContain("cargo build --release --locked --bin ledger-server");
    expect(out).toContain("cp /src/target/release/ledger-server /out/app");
    expect(out).toContain(`FROM ${IMAGES.distrolessCc.ref} AS runtime`);
    expect(out).toContain("ENV RUST_LOG=info PORT=8080");
    expect(out).toContain("COPY --from=builder --chown=65532:65532 /out/app /app/app");
    expect(out).toContain("USER 65532:65532");
    expect(out).toContain("EXPOSE 8080");
    expect(out).toContain('ENTRYPOINT ["/app/app"]');
  });

  it("configures ROCKET_ADDRESS and ROCKET_PORT for Rocket apps", () => {
    const out = rustDockerfile(facts(), {
      app: { packageName: "rocket-api", frameworks: ["rocket"] },
      port: 8000,
      planFile: "opscrew/plan.yaml",
    });
    expect(out).toContain("ROCKET_ADDRESS=0.0.0.0");
    expect(out).toContain("ROCKET_PORT=8000");
    expect(out).toContain("EXPOSE 8000");
  });

  it("omits EXPOSE and PORT for worker-only Rust apps", () => {
    const out = rustDockerfile(facts({ appKind: "worker" }), {
      app: { packageName: "job-runner" },
      planFile: "opscrew/plan.yaml",
    });
    expect(out).toContain("ENV RUST_LOG=info");
    expect(out).not.toContain("PORT=");
    expect(out).not.toContain("EXPOSE ");
  });

  it("supports monorepo appDir, supercronic, kept folders, and renderDockerAssets dispatch", () => {
    const mono = facts({ appDir: "crates/web" });
    const files = renderDockerAssets(mono, {
      appPort: 3000,
      healthPath: "/health",
      rustApp: { packageName: "web", frameworks: ["actix-web"] },
      supercronic: "arm64",
      sqliteFolder: "/app/db",
    });
    expect(files.map((f) => f.path)).toEqual([
      "crates/web/Dockerfile",
      ".dockerignore",
      ".env.example",
    ]);
    expect(files[0]?.content).toContain("COPY crates/web .");
    expect(files[0]?.content).toContain(TOOLS.supercronic.sha256.arm64);
    expect(files[0]?.content).toContain("WORKDIR /app/db");
    expect(files[1]?.content).toContain("**/target");
  });

  it("falls back to tag-only note for unpinned Rust minor versions", () => {
    const out = rustDockerfile(facts({ runtimeVersions: { rust: "1.90" } }), {
      planFile: "opscrew/plan.yaml",
    });
    expect(out).toContain("pinned by tag only");
    expect(out).toContain(
      `FROM lukemathwalker/cargo-chef:${CARGO_CHEF_VERSION}-rust-1.90-slim-bookworm AS chef`,
    );
  });

  it("rejects unsafe binary names", () => {
    expect(() =>
      rustDockerfile(facts(), {
        app: { binaryNames: ["../bad;name"] },
        planFile: "opscrew/plan.yaml",
      }),
    ).toThrow(/Invalid Rust binary name/);
  });
});
