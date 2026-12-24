import { byDefault, measuresServices } from "./__fixtures__/this-machine";

// One plan of each kind of image PostgreSQL has, and each database and cache.
measuresServices([
  byDefault("postgres"),
  { ...byDefault("postgres"), name: "vectors", options: { extensions: ["vector"] } },
  { ...byDefault("postgres"), name: "maps", options: { extensions: ["postgis"] } },
  byDefault("mysql"),
  byDefault("mariadb"),
  byDefault("mongodb"),
  byDefault("valkey"),
  { ...byDefault("valkey"), name: "queue", options: { mode: "queue" } },
  byDefault("redis"),
  byDefault("dragonfly"),
]);
