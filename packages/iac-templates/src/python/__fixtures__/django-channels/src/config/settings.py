"""Settings of the feature 084 Django Channels fixture: no database, static files collected at build."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

# The container's environment sets it; the build's collectstatic gets a throwaway value.
SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]
DEBUG = False
ALLOWED_HOSTS = ["127.0.0.1", "localhost"]

INSTALLED_APPS = ["django.contrib.staticfiles", "channels"]
MIDDLEWARE = []
ROOT_URLCONF = "config.urls"
ASGI_APPLICATION = "config.asgi.application"
DATABASES = {}

STATIC_URL = "static/"
STATIC_ROOT = BASE_DIR / "staticfiles"

# No SECURE_PROXY_SSL_HEADER: Daphne trusts no forwarded header (its --proxy-headers would take
# them from any address), so the request's scheme is the server's own.
