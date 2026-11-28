from django.conf import settings
from django.contrib.auth import get_user_model, login
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.exceptions import AuthenticationFailed, ValidationError
from rest_framework.permissions import AllowAny, BasePermission, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.common.authentication import CsrfSessionAuthentication, enforce_csrf
from apps.common.throttles import ScopedRateThrottle

from . import passkeys
from .models import Passkey
from .serializers import SessionSerializer, session_payload


class PasskeyVerified(BasePermission):
    """Signed in, and (if the person has passkeys) this session passed the passkey step."""

    message = "Finish signing in with your passkey first."

    def has_permission(self, request, view):
        return bool(request.user and request.user.is_authenticated and passkeys.session_ok(request))


def _row(p):
    return {"id": p.pk, "name": p.name, "created_at": p.created_at, "last_used_at": p.last_used_at}


class PasskeyLoginView(APIView):
    """Second step of signing in for someone who has a passkey: send the browser's answer to the challenge from the login response."""

    authentication_classes = [CsrfSessionAuthentication]
    permission_classes = [AllowAny]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "passkey"

    @extend_schema(request=None, responses=SessionSerializer, summary="Finish sign-in with a passkey")
    def post(self, request):
        enforce_csrf(request)
        user = passkeys.pending_user(request, get_user_model())
        if user is None:
            raise AuthenticationFailed("That took too long. Please sign in again.")
        credential = request.data.get("credential") if isinstance(request.data, dict) else None
        try:
            passkeys.finish_authentication(request, user, credential)
        except passkeys.PasskeyError as exc:
            passkeys.count_failure(request)
            raise AuthenticationFailed(str(exc)) from None
        request.session.pop(passkeys.PENDING, None)
        login(request, user, backend=settings.AUTHENTICATION_BACKENDS[0])
        request.session[passkeys.OK] = True
        return Response(session_payload(user))


class PasskeyListView(APIView):
    permission_classes = [PasskeyVerified]

    @extend_schema(responses={200: None}, summary="My passkeys")
    def get(self, request):
        return Response({"results": [_row(p) for p in request.user.passkeys.all()]})


class PasskeyDetailView(APIView):
    permission_classes = [PasskeyVerified]

    @extend_schema(responses={204: None}, summary="Remove one of my passkeys")
    def delete(self, request, pk):
        deleted, _ = Passkey.objects.filter(pk=pk, user=request.user).delete()
        if not deleted:
            raise ValidationError({"detail": ["That passkey wasn't found."]})
        return Response(status=status.HTTP_204_NO_CONTENT)


class PasskeyRegisterBeginView(APIView):
    permission_classes = [PasskeyVerified]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "passkey"

    @extend_schema(request=None, responses={200: None}, summary="Start adding this device's passkey")
    def post(self, request):
        return Response({"options": passkeys.begin_registration(request)})


class PasskeyRegisterFinishView(APIView):
    permission_classes = [PasskeyVerified]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "passkey"

    @extend_schema(request=None, responses={200: None}, summary="Finish adding this device's passkey")
    def post(self, request):
        data = request.data if isinstance(request.data, dict) else {}
        try:
            passkey = passkeys.finish_registration(request, data.get("credential"), data.get("name", ""))
        except passkeys.PasskeyError as exc:
            raise ValidationError({"detail": [str(exc)]}) from None
        request.session[passkeys.OK] = True  # they just proved they hold it, so this session stays trusted
        return Response(_row(passkey), status=status.HTTP_201_CREATED)
