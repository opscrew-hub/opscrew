Rails.application.configure do
  config.enable_reloading = false
  config.eager_load = true
  config.consider_all_requests_local = false

  # No assume_ssl: the app reads the scheme from kamal-proxy's X-Forwarded-Proto, which the smoke
  # tests check.

  # Log to STDOUT with the current request id as a default log tag.
  config.log_tags = [ :request_id ]
  config.logger = ActiveSupport::TaggedLogging.logger(STDOUT)
  config.log_level = :info
  config.silence_healthcheck_path = "/up"
end
