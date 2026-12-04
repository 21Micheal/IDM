from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("accounts", "0018_clientdeployment_remove_user_oidc_sub_and_more"),
    ]

    operations = [
        migrations.AddField(
            model_name="user",
            name="keycloak_id",
            field=models.CharField(
                blank=True,
                db_index=True,
                help_text="Keycloak subject (sub) UUID — durable OIDC identity link.",
                max_length=64,
                null=True,
                unique=True,
            ),
        ),
    ]
