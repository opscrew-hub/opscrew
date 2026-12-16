/**
 * What Composer adds to examples/laravel-app (its lock stays as it is for everything else) for an
 * Octane image: the Octane release the T8303b spike measured and, for RoadRunner, the PSR-7 worker
 * Octane's RoadRunner server needs, and every package they pull in, each at the version Composer
 * resolved on 2026-12-16 (no locked package changed). The spike harness and the RoadRunner smoke
 * test both add them.
 */
export const OCTANE_COMPOSER_PACKAGES = [
  "laravel/octane:2.28.0",
  "laminas/laminas-diactoros:3.10.1",
  "symfony/psr-http-message-bridge:8.2.2",
  "spiral/roadrunner-http:4.2.3",
  "google/protobuf:5.37.0",
  "roadrunner/api-dto:2.5.0",
  "roadrunner/goridge:4.6.0",
  "roadrunner/roadrunner:3.5.0",
  "roadrunner/worker:3.8.2",
  "symfony/polyfill-php83:1.44.1",
];
