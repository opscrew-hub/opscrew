"""create notes: a branch forked from visits1, which visits2 follows

Revision ID: notes1
Revises: visits1
"""

import sqlalchemy as sa
from alembic import op

revision = "notes1"
down_revision = "visits1"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("notes", sa.Column("id", sa.Integer(), primary_key=True))


def downgrade():
    op.drop_table("notes")
