"""add note to visits

Revision ID: visits2
Revises: visits1
"""

import sqlalchemy as sa
from alembic import op

revision = "visits2"
down_revision = "visits1"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("visits", sa.Column("note", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("visits", "note")
