import asyncio
import logging
from datetime import datetime
from telethon.errors import (
    FloodWaitError,
    ChatForwardsRestrictedError,
    UserIsBlockedError,
    PeerIdInvalidError,
    UsernameNotOccupiedError,
    UsernameInvalidError,
    RPCError
)

from backend.app.config import settings
from backend.app.database import SessionLocal
from backend.app.models.message import ProcessedMessage
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.models.settings import SystemSetting
from backend.app.services.queue_manager import queue_manager, QueueItem
from backend.app.services.telegram_client import telegram_manager

logger = logging.getLogger("forward_worker")


class ForwardWorker:
    def __init__(self):
        self.is_running = True

    async def start(self):
        logger.info("Forward worker started. Listening to queue...")
        while self.is_running:
            try:
                item: QueueItem = await queue_manager.get()
                await self.process_item(item)
                queue_manager.task_done()
            except asyncio.CancelledError:
                logger.info("Forward worker cancelled.")
                break
            except Exception as e:
                logger.error("Unexpected exception in forward worker loop: %s", str(e), exc_info=True)
                await asyncio.sleep(1)

    async def process_item(self, item: QueueItem):
        """Processes a single queued message item for all recipients of the item's account."""
        account_id = getattr(item, "account_id", 1) or 1
        svc = telegram_manager.get_service(account_id)
        db = SessionLocal()
        try:
            delay_setting = db.query(SystemSetting).filter(
                SystemSetting.account_id == account_id,
                SystemSetting.key == "FORWARD_DELAY"
            ).first()
            forward_delay = float(delay_setting.value) if delay_setting else settings.FORWARD_DELAY

            for recipient_username in item.recipients:
                already_processed = db.query(ProcessedMessage).filter(
                    ProcessedMessage.account_id == account_id,
                    ProcessedMessage.chat_id == item.chat_id,
                    ProcessedMessage.message_id == item.message_id,
                    ProcessedMessage.recipient == recipient_username
                ).first()

                if already_processed:
                    continue

                rec_db = db.query(Recipient).filter(
                    Recipient.account_id == account_id,
                    Recipient.username == recipient_username,
                    Recipient.enabled == True
                ).first()

                if not rec_db:
                    continue

                success = False
                error_msg = None
                status = "FAILED"

                for attempt in range(1, settings.MAX_RETRY_ATTEMPTS + 1):
                    try:
                        if not svc.client or not svc.client.is_connected():
                            await svc.connect_and_start()

                        await svc.client.forward_messages(
                            entity=recipient_username,
                            messages=item.message_id,
                            from_peer=item.chat_id
                        )

                        success = True
                        status = "FORWARDED"
                        break

                    except FloodWaitError as e:
                        status = "FLOOD_WAIT"
                        error_msg = f"FloodWait: {e.seconds}s"
                        await asyncio.sleep(e.seconds + 1)
                        continue

                    except ChatForwardsRestrictedError:
                        status = "PROTECTED_CONTENT"
                        error_msg = "Content protection enabled in group. Cannot forward."
                        break

                    except (UsernameNotOccupiedError, UsernameInvalidError, PeerIdInvalidError) as e:
                        status = "INVALID_RECIPIENT"
                        error_msg = f"Invalid recipient username: {str(e)}"
                        break

                    except UserIsBlockedError:
                        status = "BLOCKED"
                        error_msg = "User has blocked incoming messages."
                        break

                    except RPCError as e:
                        error_msg = f"RPC Error (attempt {attempt}): {str(e)}"
                        if attempt < settings.MAX_RETRY_ATTEMPTS:
                            await asyncio.sleep(attempt * 2)
                    except Exception as e:
                        error_msg = f"Unknown Error (attempt {attempt}): {str(e)}"
                        if attempt < settings.MAX_RETRY_ATTEMPTS:
                            await asyncio.sleep(attempt * 2)

                db.add(ProcessedMessage(
                    account_id=account_id,
                    chat_id=item.chat_id,
                    message_id=item.message_id,
                    recipient=recipient_username,
                    status=status
                ))

                db.add(ForwardLog(
                    account_id=account_id,
                    group_title=item.group_title,
                    chat_id=item.chat_id,
                    message_id=item.message_id,
                    sender_name=item.sender_name,
                    matched_keywords=",".join(item.matched_keywords),
                    recipient=recipient_username,
                    status=status,
                    error_message=error_msg
                ))

                if success:
                    rec_db.forwarded_count += 1
                    rec_db.last_forward_at = datetime.utcnow()

                    group_db = db.query(MonitoredGroup).filter(
                        MonitoredGroup.account_id == account_id,
                        MonitoredGroup.chat_id == item.chat_id
                    ).first()
                    if group_db:
                        group_db.forwarded_count += 1

                db.commit()

                if forward_delay > 0:
                    await asyncio.sleep(forward_delay)

        finally:
            db.close()

    def stop(self):
        self.is_running = False


forward_worker = ForwardWorker()
