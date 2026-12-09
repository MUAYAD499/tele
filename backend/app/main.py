import os
import asyncio
import logging
from datetime import datetime
from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from backend.app.database import engine, Base, SessionLocal, ensure_multi_account_sqlite_migration
from backend.app.config import settings

# -------------------------------------------------------------------
# Automatic Directory Initialization & Permission Setup (Fix HTTP 500)
# -------------------------------------------------------------------
DATA_DIR = os.getenv("DATA_DIR", settings.DATA_DIR or "./data")
SESSION_NAME = os.getenv("TELEGRAM_SESSION_NAME", settings.TELEGRAM_SESSION_NAME or "userbot")
SESSION_PATH = os.path.join(DATA_DIR, SESSION_NAME)

os.makedirs(os.path.dirname(SESSION_PATH), exist_ok=True)
os.makedirs(DATA_DIR, exist_ok=True)
try:
    os.chmod(DATA_DIR, 0o777)
    os.chmod(os.path.dirname(SESSION_PATH), 0o777)
except Exception:
    pass

# Register all models cleanly
from backend.app.models.account import TelegramAccount
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.models.message import ProcessedMessage
from backend.app.models.settings import SystemSetting

from backend.app.api.dependencies import seed_account_defaults
from backend.app.services.telegram_client import telegram_manager

from backend.app.api.accounts import router as accounts_router
from backend.app.api.auth import router as auth_router
from backend.app.api.system import router as system_router
from backend.app.api.keywords import router as keywords_router
from backend.app.api.recipients import router as recipients_router
from backend.app.api.groups import router as groups_router
from backend.app.api.logs import router as logs_router
from backend.app.api.stats import router as stats_router
from backend.app.api.settings import router as settings_router
from backend.app.api.telegram import router as telegram_router

logger = logging.getLogger("main")
logging.basicConfig(level=getattr(logging, settings.LOG_LEVEL, logging.INFO))


def seed_initial_data():
    """Migrates legacy schema if needed, initializes tables, and ensures primary Account #1 exists."""
    ensure_multi_account_sqlite_migration()
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        if db.query(TelegramAccount).count() == 0:
            default_acc = TelegramAccount(id=1, label="الحساب الرئيسي #1", should_run=True)
            db.add(default_acc)
            db.commit()
            seed_account_defaults(db, 1)
        else:
            accounts = db.query(TelegramAccount).all()
            for acc in accounts:
                seed_account_defaults(db, acc.id)
    finally:
        db.close()


@asynccontextmanager
async def lifespan(app: FastAPI):
    seed_initial_data()
    logger.info("Multi-account database schemas and seed data ready.")

    asyncio.create_task(telegram_manager.connect_all())
    reconnect_task = asyncio.create_task(telegram_manager.start_auto_reconnect_loop())

    yield

    reconnect_task.cancel()
    await telegram_manager.disconnect_all()
    logger.info("Application shutdown complete. All Telegram sessions preserved.")


app = FastAPI(
    title="Telegram Userbot Filter & Forwarder API (Multi-Account)",
    description="Production-Ready Multi-Account Telegram MTProto Userbot for Arabic message filtering and forwarding",
    version="2.0.0",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
@app.head("/health")
@app.get("/api/health")
@app.head("/api/health")
async def health_check():
    """Ultra-fast keep-alive health check for UptimeRobot, Render, and monitoring bots."""
    return {
        "status": "healthy",
        "service": "telegram-userbot-multi",
        "accounts_count": len(telegram_manager.get_all_account_ids_from_db()),
        "is_connected": telegram_manager.any_connected(),
        "is_running": telegram_manager.any_running(),
        "timestamp": datetime.utcnow().isoformat()
    }


app.include_router(accounts_router)
app.include_router(auth_router)
app.include_router(system_router)
app.include_router(keywords_router)
app.include_router(recipients_router)
app.include_router(groups_router)
app.include_router(logs_router)
app.include_router(stats_router)
app.include_router(settings_router)
app.include_router(telegram_router)


BASE_DIR = Path(__file__).resolve().parent.parent.parent
DIST_DIR = BASE_DIR / "dist"
if not DIST_DIR.exists():
    cwd_dist = Path.cwd() / "dist"
    if cwd_dist.exists():
        DIST_DIR = cwd_dist

assets_dir = DIST_DIR / "assets"
if assets_dir.is_dir():
    app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")


@app.get("/")
@app.head("/")
async def root():
    index_file = DIST_DIR / "index.html"
    if index_file.is_file():
        return FileResponse(str(index_file))
    return {
        "service": "Telegram Userbot Message Filter & Forwarder (Multi-Account)",
        "status": "online",
        "version": "2.0.0",
        "matching_rule": "يكفي وجود كلمة مفتاحية واحدة فقط",
        "api_docs": "/docs",
        "message": "dist/index.html not found. Run 'npm run build' to build React frontend."
    }


@app.get("/{full_path:path}")
async def serve_spa_or_static(full_path: str):
    if full_path.startswith("api/") or full_path == "api":
        raise HTTPException(status_code=404, detail="API endpoint not found")
    if full_path in ("docs", "redoc", "openapi.json"):
        raise HTTPException(status_code=404, detail="Not found")

    static_file = DIST_DIR / full_path
    if static_file.is_file():
        return FileResponse(str(static_file))

    index_file = DIST_DIR / "index.html"
    if index_file.is_file():
        return FileResponse(str(index_file))

    raise HTTPException(status_code=404, detail="Not found")
