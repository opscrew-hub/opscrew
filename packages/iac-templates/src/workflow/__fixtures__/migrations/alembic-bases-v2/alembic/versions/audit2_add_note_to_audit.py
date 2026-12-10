"""add note to audit: one of the two bases' branches upgraded

Revision ID: audit2
Revises: audit1
"""

import sqlalchemy as sa
from alembic import op

revision = "audit2"
down_revision = "audit1"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("audit", sa.Column("note", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("audit", "note")
