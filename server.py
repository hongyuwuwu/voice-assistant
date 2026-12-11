from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import os
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlsplit

import websockets
from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.websockets import WebSocketDisconnect, WebSocketState

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
API_KEY = os.getenv("DASHSCOPE_API_KEY", "").strip()
WORKSPACE_ID = os.getenv("DASHSCOPE_WORKSPACE_ID", "").strip()
REGION = os.getenv("DASHSCOPE_REGION", "cn-beijing").strip() or "cn-beijing"
MODEL = (os.getenv("QWEN_REALTIME_MODEL", "qwen-audio-3.1-realtime-flash").strip() or "qwen-audio-3.1-realtime-flash")
VOICE = (os.getenv("QWEN_REALTIME_VOICE", "longanqian_v3.1").strip() or "longanqian_v3.1")
TURN_DETECTION = os.getenv("QWEN_TURN_DETECTION", "server_vad").strip() or "server_vad"
MAX_AUDIO_FRAME_BYTES = 64 * 1024
MAX_TEXT_LENGTH = 8000

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("voice-assistant")

app = FastAPI(title="小秘语音助手", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def upstream_url() -> str:
    custom_base = os.getenv("DASHSCOPE_WS_URL", "").strip().rstrip("/")
    if custom_base:
        base = custom_base
    else:
        if WORKSPACE_ID:
            host = f"{WORKSPACE_ID}.{REGION}.maas.aliyuncs.com"
        elif REGION == "ap-southeast-1":
            host = "dashscope-intl.aliyuncs.com"
        else:
            host = "dashscope.aliyuncs.com"
        base = f"wss://{host}/api-ws/v1/realtime"

    separator = "&" if "?" in base else "?"
    return f"{base}{separator}{urlencode({'model': MODEL})}"


def event(name: str, **payload: Any) -> str:
    return json.dumps(
        {"type": name, "event_id": f"evt_{uuid.uuid4().hex}", **payload},
        ensure_ascii=False,
    )


def session_update() -> str:
    if TURN_DETECTION in {"smart_turn", "smart_turn_v2"}:
        turn_detection: dict[str, Any] = {
            "type": TURN_DETECTION,
            "threshold": 0.5,
        }
    else:
        turn_detection = {
            "type": "server_vad",
            "threshold": 0.5,
            "silence_duration_ms": 800,
        }

    return event(
        "session.update",
        session={
            "modalities": ["text", "audio"],
            "voice": VOICE,
            "instructions": (
                "你叫小秘，是用户的中文语音助手。称呼用户为董事长，语气自然、亲切、简洁。"
                "默认使用中文口语回答，不使用 Emoji 或 Markdown。简单问题简短回答；复杂问题"
                "优先保证事实、数字和关键步骤完整。不要反复追问或复述用户的问题。"
            ),
            "input_audio_format": "pcm",
            "output_audio_format": "pcm",
            "turn_detection": turn_detection,
            "max_history_turns": 20,
        },
    )


async def send_browser_error(browser: WebSocket, message: str) -> None:
    if browser.client_state != WebSocketState.CONNECTED:
        return
    with contextlib.suppress(RuntimeError):
        await browser.send_text(
            json.dumps({"type": "server.error", "message": message}, ensure_ascii=False)
        )


def same_origin(browser: WebSocket) -> bool:
    origin = browser.headers.get("origin")
    if not origin:
        return True
    return urlsplit(origin).netloc.lower() == browser.headers.get("host", "").lower()


async def browser_to_model(browser: WebSocket, upstream: Any) -> None:
    while True:
        message = await browser.receive()
        if message["type"] == "websocket.disconnect":
            return

        audio = message.get("bytes")
        if audio is not None:
            if not audio:
                continue
            if len(audio) % 2 or len(audio) > MAX_AUDIO_FRAME_BYTES:
                await send_browser_error(browser, "音频帧格式不正确或超过大小限制。")
                continue
            await upstream.send(
                event(
                    "input_audio_buffer.append",
                    audio=base64.b64encode(audio).decode("ascii"),
                )
            )
            continue

        raw_text = message.get("text")
        if not raw_text:
            continue
        try:
            client_event = json.loads(raw_text)
        except json.JSONDecodeError:
            await send_browser_error(browser, "客户端消息不是有效 JSON。")
            continue

        message_type = client_event.get("type")
        if message_type == "client.ping":
            await browser.send_text(json.dumps({"type": "client.pong"}))
        elif message_type == "response.cancel":
            await upstream.send(event("response.cancel"))
        elif message_type == "text.message":
            text = str(client_event.get("text", "")).strip()
            if not text:
                continue
            if len(text) > MAX_TEXT_LENGTH:
                await send_browser_error(browser, f"文字消息不能超过 {MAX_TEXT_LENGTH} 字。")
                continue
            await upstream.send(
                event(
                    "conversation.item.create",
                    item={
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": text}],
                    },
                )
            )
            await upstream.send(
                event("response.create", response={"modalities": ["text", "audio"]})
            )
        else:
            await send_browser_error(browser, "不支持的客户端消息类型。")


async def model_to_browser(browser: WebSocket, upstream: Any) -> None:
    async for raw_event in upstream:
        if isinstance(raw_event, bytes):
            continue
        try:
            parsed = json.loads(raw_event)
        except json.JSONDecodeError:
            logger.warning("忽略一条非 JSON 上游事件")
            continue

        event_type = parsed.get("type", "unknown")
        if event_type == "error":
            detail = parsed.get("error", {}).get("message", "未知错误")
            logger.warning("Qwen Realtime 返回错误：%s", detail)
        elif event_type != "response.audio.delta":
            logger.info("Qwen 事件：%s", event_type)

        await browser.send_text(json.dumps(parsed, ensure_ascii=False))


async def relay(browser: WebSocket, upstream: Any) -> None:
    tasks = {
        asyncio.create_task(browser_to_model(browser, upstream)),
        asyncio.create_task(model_to_browser(browser, upstream)),
    }
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health", include_in_schema=False)
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "api_key_configured": bool(API_KEY),
        "workspace_configured": bool(WORKSPACE_ID),
        "model": MODEL,
        "turn_detection": TURN_DETECTION,
        "input_audio": "PCM 16 kHz / 16 bit / mono",
        "output_audio": "PCM 24 kHz / 16 bit / mono",
    }


@app.websocket("/ws")
async def voice_socket(browser: WebSocket) -> None:
    await browser.accept()
    if not same_origin(browser):
        await send_browser_error(browser, "只允许从本服务页面建立语音连接。")
        await browser.close(code=1008)
        return
    if not API_KEY:
        await send_browser_error(
            browser,
            "服务端尚未配置 DASHSCOPE_API_KEY。请编辑 .env 后重启服务。",
        )
        await browser.close(code=1008)
        return

    try:
        async with websockets.connect(
            upstream_url(),
            additional_headers={"Authorization": f"Bearer {API_KEY}"},
            open_timeout=20,
            ping_interval=20,
            ping_timeout=20,
            max_size=4 * 1024 * 1024,
        ) as upstream:
            await upstream.send(session_update())
            await relay(browser, upstream)
    except WebSocketDisconnect:
        pass
    except websockets.exceptions.InvalidStatus as exc:
        response = getattr(exc, "response", None)
        status = getattr(response, "status_code", "unknown")
        upstream_code = ""
        body = getattr(response, "body", None)
        if body:
            with contextlib.suppress(ValueError, UnicodeDecodeError):
                payload = json.loads(bytes(body).decode("utf-8"))
                upstream_code = str(payload.get("code", ""))

        logger.warning(
            "连接 Qwen Realtime 失败，HTTP 状态：%s，上游错误码：%s",
            status,
            upstream_code or "unknown",
        )
        if status == 401:
            message = (
                f"百炼鉴权失败（HTTP 401 {upstream_code or 'Unauthorized'}）。"
                "请检查 API Key 是否完整有效、不要带 Bearer 前缀，并确认 Key 与地域匹配；"
                "修改 .env 后需要重启服务。"
            )
        elif status == 403:
            message = (
                f"百炼拒绝访问（HTTP 403 {upstream_code or 'Forbidden'}）。"
                "请检查 API Key 所属业务空间、DASHSCOPE_WORKSPACE_ID、地域及模型权限。"
            )
        elif status == 404:
            message = (
                f"未找到 Realtime 接入地址或模型（HTTP 404 {upstream_code or 'NotFound'}）。"
                "请检查地域、业务空间专属域名、DASHSCOPE_WS_URL 和模型名称。"
            )
        else:
            message = f"无法连接 Qwen Realtime（HTTP {status}）。请查看终端日志。"
        await send_browser_error(browser, message)
    except (websockets.exceptions.ConnectionClosed, OSError) as exc:
        logger.warning("语音连接已结束：%s", type(exc).__name__)
        await send_browser_error(browser, "语音连接中断，请重新开始对话。")
    except Exception:
        logger.exception("语音中继发生未处理异常")
        await send_browser_error(browser, "服务端发生异常，请查看终端日志。")
    finally:
        if browser.client_state == WebSocketState.CONNECTED:
            with contextlib.suppress(RuntimeError):
                await browser.close(code=1000)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "7860")),
        log_level="info",
    )
