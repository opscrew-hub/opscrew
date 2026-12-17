"""ASGI entrypoint of the feature 084 Django Channels fixture, which Daphne serves."""
import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
# Django's ASGI app loads the settings before Channels' routing imports anything that reads them.
django_asgi_app = get_asgi_application()

from channels.routing import ProtocolTypeRouter  # noqa: E402

application = ProtocolTypeRouter({"http": django_asgi_app})
