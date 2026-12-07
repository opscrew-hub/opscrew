"""create audit: the audit branch's base, independent of the visits branch

Revision ID: audit1
Revises:
"""

import sqlalchemy as sa
from alembic import op

revision = "audit1"
down_revision = None
branch_labels = ("audit",)
depends_on = None


def upgrade():
    op.create_table("audit", sa.Column("id", sa.Integer(), primary_key=True))


def downgrade():
    op.drop_table("audit")
