"""AUTH_MODE=keycloak: resolve_dms_user binds / JIT-creates — no login allowlist."""
from django.test import TestCase, override_settings

from .models import Role, User
from .oidc_auth import resolve_dms_user


@override_settings(AUTH_MODE="keycloak")
class ResolveDmsUserTests(TestCase):
    def test_match_by_keycloak_id(self):
        existing = User.objects.create_user(
            email="a@example.com",
            password="unused",
            first_name="A",
            last_name="User",
            keycloak_id="sub-a",
        )
        user = resolve_dms_user({"sub": "sub-a", "email": "other@example.com"})
        self.assertEqual(user.id, existing.id)

    def test_email_bind_sets_keycloak_id(self):
        existing = User.objects.create_user(
            email="b@example.com",
            password="unused",
            first_name="B",
            last_name="User",
        )
        user = resolve_dms_user({"sub": "sub-b", "email": "b@example.com"})
        self.assertEqual(user.id, existing.id)
        existing.refresh_from_db()
        self.assertEqual(existing.keycloak_id, "sub-b")

    def test_jit_creates_viewer_without_password(self):
        user = resolve_dms_user({
            "sub": "sub-new",
            "email": "new@example.com",
            "given_name": "New",
            "family_name": "Person",
        })
        self.assertEqual(user.email, "new@example.com")
        self.assertEqual(user.keycloak_id, "sub-new")
        self.assertEqual(user.role, Role.VIEWER)
        self.assertFalse(user.has_usable_password)
        self.assertFalse(user.must_change_password)
        self.assertTrue(user.password.startswith("!"))
        self.assertEqual(User.objects.filter(email="new@example.com").count(), 1)

    def test_jit_requires_email(self):
        with self.assertRaises(ValueError):
            resolve_dms_user({"sub": "sub-no-email"})
