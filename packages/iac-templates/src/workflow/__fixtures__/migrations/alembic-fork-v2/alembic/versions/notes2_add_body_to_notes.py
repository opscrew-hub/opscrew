"""add body to notes

Revision ID: notes2
Revises: notes1
"""

import sqlalchemy as sa
from alembic import op

revision = "notes2"
down_revision = "notes1"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("notes", sa.Column("body", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("notes", "body")
