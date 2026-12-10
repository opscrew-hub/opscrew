"""create tags: a new independent base

Revision ID: tags1
Revises:
"""

import sqlalchemy as sa
from alembic import op

revision = "tags1"
down_revision = None
branch_labels = ("tags",)
depends_on = None


def upgrade():
    op.create_table("tags", sa.Column("id", sa.Integer(), primary_key=True))


def downgrade():
    op.drop_table("tags")
