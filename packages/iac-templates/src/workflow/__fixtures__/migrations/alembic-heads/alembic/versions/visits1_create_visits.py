"""create visits: the visits branch's base

Revision ID: visits1
Revises:
"""

import sqlalchemy as sa
from alembic import op

revision = "visits1"
down_revision = None
branch_labels = ("visits",)
depends_on = None


def upgrade():
    op.create_table("visits", sa.Column("id", sa.Integer(), primary_key=True))


def downgrade():
    op.drop_table("visits")
