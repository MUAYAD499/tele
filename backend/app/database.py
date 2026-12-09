import os
import logging
from sqlalchemy import create_engine, text, inspect
from sqlalchemy.orm import sessionmaker, declarative_base
from backend.app.config import settings

logger = logging.getLogger("database")

os.makedirs("./data", exist_ok=True)

connect_args = {"check_same_thread": False} if settings.DATABASE_URL.startswith("sqlite") else {}

engine = create_engine(
    settings.DATABASE_URL,
    connect_args=connect_args,
    pool_pre_ping=True
)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def ensure_multi_account_sqlite_migration():
    """
    Safely upgrades a legacy single-account SQLite database.db to multi-account schema:
    If any existing table lacks 'account_id', backs up rows and recreates with composite
    UniqueConstraints so multiple accounts can share keywords/recipients/groups/settings.
    """
    if not settings.DATABASE_URL.startswith("sqlite"):
        return

    inspector = inspect(engine)
    existing_tables = set(inspector.get_table_names())
    target_tables = [
        "keywords",
        "recipients",
        "monitored_groups",
        "forward_logs",
        "processed_messages",
        "system_settings",
    ]

    tables_needing_upgrade = []
    for tbl in target_tables:
        if tbl in existing_tables:
            cols = {c["name"] for c in inspector.get_columns(tbl)}
            if "account_id" not in cols:
                tables_needing_upgrade.append(tbl)

    if not tables_needing_upgrade:
        Base.metadata.create_all(bind=engine)
        return

    logger.info("Migrating legacy SQLite tables to multi-account schema: %s", tables_needing_upgrade)
    with engine.begin() as conn:
        backups = {}
        for tbl in tables_needing_upgrade:
            rows = conn.execute(text(f"SELECT * FROM {tbl}")).mappings().all()
            backups[tbl] = [dict(r) for r in rows]
            conn.execute(text(f"DROP TABLE IF EXISTS {tbl}"))

    # Recreate tables with updated SQLAlchemy models (including account_id & composite unique constraints)
    Base.metadata.create_all(bind=engine)

    # Restore backed up rows into Account #1
    with engine.begin() as conn:
        for tbl, rows in backups.items():
            if not rows:
                continue
            valid_cols = {c["name"] for c in inspect(engine).get_columns(tbl)}
            for r in rows:
                r["account_id"] = 1
                filtered = {k: v for k, v in r.items() if k in valid_cols}
                cols_sql = ", ".join(filtered.keys())
                params_sql = ", ".join(f":{k}" for k in filtered.keys())
                conn.execute(text(f"INSERT INTO {tbl} ({cols_sql}) VALUES ({params_sql})"), filtered)
    logger.info("SQLite multi-account migration completed cleanly.")
