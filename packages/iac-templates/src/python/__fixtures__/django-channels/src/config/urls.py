"""Routes of the feature 084 Django Channels fixture."""
import time

from django.http import HttpResponse, JsonResponse
from django.urls import path


def health(request):
    return HttpResponse("ok")


def slow(request):
    time.sleep(float(request.GET.get("s", "1")))
    return HttpResponse("done")


def whoami(request):
    return JsonResponse({"scheme": request.scheme, "client": request.META.get("REMOTE_ADDR")})


urlpatterns = [path("health", health), path("slow", slow), path("whoami", whoami)]
