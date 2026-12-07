"""add tag to visits

Revision ID: visits3
Revises: visits2
"""

import sqlalchemy as sa
from alembic import op

revision = "visits3"
down_revision = "visits2"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("visits", sa.Column("tag", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("visits", "tag")
