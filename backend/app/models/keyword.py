from datetime import datetime
from sqlalchemy import Column, Integer, String, Boolean, DateTime, UniqueConstraint
from backend.app.database import Base


class Keyword(Base):
    __tablename__ = "keywords"

    id = Column(Integer, primary_key=True, index=True)
    account_id = Column(Integer, default=1, nullable=False, index=True)
    keyword = Column(String(255), nullable=False, index=True)
    normalized_keyword = Column(String(255), nullable=False, index=True)
    enabled = Column(Boolean, default=True, nullable=False)
    matched_count = Column(Integer, default=0, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

    __table_args__ = (
        UniqueConstraint("account_id", "keyword", name="uq_account_keyword"),
    )
