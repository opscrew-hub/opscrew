import { byDefault, measuresServices } from "./__fixtures__/this-machine";

measuresServices([
  byDefault("opensearch"),
  byDefault("elasticsearch"),
  byDefault("meilisearch"),
  byDefault("typesense"),
  byDefault("clickhouse"),
  byDefault("neo4j"),
]);
