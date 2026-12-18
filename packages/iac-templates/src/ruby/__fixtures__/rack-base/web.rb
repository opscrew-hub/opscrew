# The shared Ruby image's smoke test (T8503): what the web command sees, as one JSON line.
require "bundler/setup"
require "json"
require "msgpack"
require "rack"

puts JSON.generate(
  uid: Process.uid,
  gid: Process.gid,
  workers: ENV["WEB_CONCURRENCY"],
  yjit: defined?(RubyVM::YJIT) ? RubyVM::YJIT.enabled? : false,
  jemalloc: File.read("/proc/self/maps").include?("libjemalloc"),
  pid1: File.basename(File.read("/proc/1/cmdline").split("\0").first.to_s),
  ruby: RUBY_VERSION,
  rack: Rack.release,
  msgpack: MessagePack.unpack(MessagePack.pack([1, "a"])),
)
