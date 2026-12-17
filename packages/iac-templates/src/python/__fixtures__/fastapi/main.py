"""The feature 084 FastAPI fixture."""
import asyncio

from fastapi import FastAPI, Request
from fastapi.responses import PlainTextResponse

app = FastAPI()


@app.get("/health", response_class=PlainTextResponse)
async def health() -> str:
    return "ok"


@app.get("/slow", response_class=PlainTextResponse)
async def slow(s: float = 1) -> str:
    await asyncio.sleep(s)
    return "done"


@app.get("/whoami")
async def whoami(request: Request) -> dict:
    return {"scheme": request.url.scheme, "client": request.client.host if request.client else None}
