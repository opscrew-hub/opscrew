package app;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;

public final class Server {
  private static String env(String key, String fallback) {
    String val = System.getenv(key);
    return (val == null || val.isEmpty()) ? fallback : val;
  }

  private static String esc(String s) {
    return s.replace("\\", "\\\\").replace("\"", "\\\"");
  }

  public static void main(String[] args) throws Exception {
    int port = Integer.parseInt(env("SERVER_PORT", env("PORT", "8080")));
    HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());

    server.createContext(
        "/health",
        exchange -> {
          String proto = exchange.getRequestHeaders().getFirst("X-Forwarded-Proto");
          String body =
              String.format(
                  "{\"status\":\"ok\",\"pid\":%d,\"javaToolOptions\":\"%s\",\"serverShutdown\":\"%s\",\"forwardHeaders\":\"%s\",\"xForwardedProto\":\"%s\"}",
                  ProcessHandle.current().pid(),
                  esc(env("JAVA_TOOL_OPTIONS", "")),
                  esc(env("SERVER_SHUTDOWN", "")),
                  esc(env("SERVER_FORWARD_HEADERS_STRATEGY", "")),
                  esc(proto == null ? "" : proto));
          byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
          exchange.getResponseHeaders().set("Content-Type", "application/json");
          exchange.sendResponseHeaders(200, bytes.length);
          try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
          }
        });

    server.createContext(
        "/slow",
        exchange -> {
          try {
            Thread.sleep(1500);
          } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
          }
          byte[] bytes = "drained".getBytes(StandardCharsets.UTF_8);
          exchange.sendResponseHeaders(200, bytes.length);
          try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
          }
        });

    Runtime.getRuntime()
        .addShutdownHook(
            new Thread(
                () -> {
                  server.stop(5);
                }));

    server.start();
  }
}
