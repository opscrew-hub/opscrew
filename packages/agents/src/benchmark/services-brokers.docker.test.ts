import { byDefault, measuresServices } from "./__fixtures__/this-machine";

measuresServices([
  byDefault("rabbitmq"),
  byDefault("nats"),
  byDefault("kafka"),
  byDefault("redpanda"),
  byDefault("garage"),
]);
