using Microsoft.AspNetCore.HttpOverrides;

var builder = WebApplication.CreateBuilder(args);
builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
});

var app = builder.Build();
app.UseForwardedHeaders();

app.MapGet("/health", (HttpContext ctx) => Results.Json(new
{
    status = "ok",
    pid = Environment.ProcessId,
    environment = app.Environment.EnvironmentName,
    gcHardLimit = Environment.GetEnvironmentVariable("DOTNET_GCHeapHardLimitPercent") ?? "",
    diagnostics = Environment.GetEnvironmentVariable("DOTNET_EnableDiagnostics") ?? "",
    forwardedHeadersEnabled = Environment.GetEnvironmentVariable("ASPNETCORE_FORWARDEDHEADERS_ENABLED") ?? "",
    scheme = ctx.Request.Scheme,
}));

app.MapGet("/slow", async () =>
{
    await Task.Delay(1500);
    return Results.Text("drained");
});

app.Run();
