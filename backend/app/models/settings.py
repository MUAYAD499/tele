from datetime import datetime
from sqlalchemy import Column, Integer, String, DateTime, UniqueConstraint
from backend.app.database import Base


class SystemSetting(Base):
    __tablename__ = "system_settings"

    id = Column(Integer, primary_key=True, index=True)
    account_id = Column(Integer, default=1, nullable=False, index=True)
    key = Column(String(100), nullable=False, index=True)
    value = Column(String(255), nullable=False)
    description = Column(String(255), nullable=True)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

    __table_args__ = (
        UniqueConstraint("account_id", "key", name="uq_account_setting_key"),
    )
