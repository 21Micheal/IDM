from django.db import migrations


def set_legacy_password_flag_default(apps, schema_editor):
    """Keep inserts compatible with databases carrying an obsolete column.

    ``has_usable_password`` is a method on Django's AbstractBaseUser, not a
    database field in this application. Some existing databases nevertheless
    have a legacy NOT NULL column with that name. Since the ORM does not know
    about it, inserts omit it; give it the value expected for newly-created
    password-authenticated users when the column is present.
    """
    connection = schema_editor.connection
    table_name = "accounts_user"

    with connection.cursor() as cursor:
        columns = {
            column.name
            for column in connection.introspection.get_table_description(cursor, table_name)
        }

    if "has_usable_password" not in columns:
        return

    table = connection.ops.quote_name(table_name)
    column = connection.ops.quote_name("has_usable_password")
    if connection.vendor == "postgresql":
        schema_editor.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} SET DEFAULT TRUE"
        )
    elif connection.vendor == "mysql":
        schema_editor.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} SET DEFAULT 1"
        )


class Migration(migrations.Migration):

    dependencies = [
        ("accounts", "0018_user_staff_profile_details"),
    ]

    operations = [
        migrations.RunPython(
            set_legacy_password_flag_default,
            migrations.RunPython.noop,
        ),
    ]
