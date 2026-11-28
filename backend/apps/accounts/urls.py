from django.urls import path

from . import passkey_views, views

urlpatterns = [
    path("csrf/", views.CsrfView.as_view(), name="auth-csrf"),
    path("login/", views.LoginView.as_view(), name="auth-login"),
    path("logout/", views.LogoutView.as_view(), name="auth-logout"),
    path("me/", views.MeView.as_view(), name="auth-me"),
    path("options/", views.OptionsView.as_view(), name="auth-options"),
    path("signup/", views.SignupView.as_view(), name="auth-signup"),
    path("password/", views.ChangePasswordView.as_view(), name="auth-password"),
    path("passkey/login/", passkey_views.PasskeyLoginView.as_view(), name="auth-passkey-login"),
    path("passkeys/", passkey_views.PasskeyListView.as_view(), name="auth-passkeys"),
    path("passkeys/<int:pk>/", passkey_views.PasskeyDetailView.as_view(), name="auth-passkey"),
    path("passkeys/register/begin/", passkey_views.PasskeyRegisterBeginView.as_view(), name="auth-passkey-register-begin"),
    path("passkeys/register/finish/", passkey_views.PasskeyRegisterFinishView.as_view(), name="auth-passkey-register-finish"),
]
