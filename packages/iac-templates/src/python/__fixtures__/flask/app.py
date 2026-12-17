"""The feature 084 Flask fixture, built by an app factory."""
import time

from flask import Flask, jsonify, request


def create_app() -> Flask:
    app = Flask(__name__)

    @app.get("/health")
    def health():
        return "ok"

    @app.get("/slow")
    def slow():
        time.sleep(float(request.args.get("s", "1")))
        return "done"

    @app.get("/whoami")
    def whoami():
        return jsonify(scheme=request.scheme, client=request.remote_addr)

    return app
