from django.urls import path, include
from rest_framework.routers import DefaultRouter
from .views import (
    LoginView, VerifyOTPView, ResendOTPView,
    MeView, ChangePasswordView, EnableMFAView, UserPreferencesView, UserSignatureView, UserSignatureImageView,
    PasswordResetRequestView, PasswordResetConfirmView, DeploymentView, ConfigView, OIDCExchangeView,
    LogoutView, BackchannelLogoutView,
    UserViewSet, DepartmentViewSet, UserGroupViewSet, UserDelegationViewSet,
)

router = DefaultRouter()
router.register(r"users",       UserViewSet,          basename="user")
router.register(r"departments", DepartmentViewSet,    basename="department")
router.register(r"groups",      UserGroupViewSet,     basename="group")
router.register(r"delegations", UserDelegationViewSet, basename="delegation")

urlpatterns = [
    # Public config
    path("config/",              ConfigView.as_view(),         name="config"),
    # OIDC exchange (Keycloak SSO)
    path("auth/oidc/exchange/",  OIDCExchangeView.as_view(),   name="oidc-exchange"),
    path(
        "auth/oidc/backchannel-logout/",
        BackchannelLogoutView.as_view(),
        name="oidc-backchannel-logout",
    ),
    # Auth
    path("auth/logout/",          LogoutView.as_view(),        name="logout"),
    path("auth/login/",           LoginView.as_view(),         name="login"),
    path("auth/verify-otp/",      VerifyOTPView.as_view(),     name="verify-otp"),
    path("auth/resend-otp/",      ResendOTPView.as_view(),     name="resend-otp"),
    path("auth/me/",              MeView.as_view(),            name="me"),
    path("auth/deployment/",      DeploymentView.as_view(),    name="deployment"),
    path("auth/change-password/", ChangePasswordView.as_view(), name="change-password"),
    path("auth/mfa/",             EnableMFAView.as_view(),     name="toggle-mfa"),
    path("auth/preferences/",     UserPreferencesView.as_view(), name="preferences"),
    path("auth/signature/",       UserSignatureView.as_view(), name="signature"),
    path("auth/signature/image/<uuid:signature_id>/", UserSignatureImageView.as_view(), name="signature-image"),
    # Password reset
    path("auth/password-reset/request/",  PasswordResetRequestView.as_view(),  name="password-reset-request"),
    path("auth/password-reset/confirm/", PasswordResetConfirmView.as_view(), name="password-reset-confirm"),
    # User, department & group management
    path("", include(router.urls)),
]
