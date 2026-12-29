"""notification dedupe key

Revision ID: c4a8e91d3b20
Revises: 995ed29cde1f
Create Date: 2026-12-29 10:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c4a8e91d3b20"
down_revision: str | None = "995ed29cde1f"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 历史行 dedupe_key 保持 NULL：部分唯一索引只约束非空行，
    # 存量库升级不会因既有数据冲突而失败。
    op.add_column(
        "notifications",
        sa.Column("dedupe_key", sa.String(length=128), nullable=True),
    )
    op.create_index(
        "uq_notifications_user_dedupe_key",
        "notifications",
        ["user_id", "dedupe_key"],
        unique=True,
        postgresql_where=sa.text("dedupe_key IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_notifications_user_dedupe_key", table_name="notifications")
    op.drop_column("notifications", "dedupe_key")
