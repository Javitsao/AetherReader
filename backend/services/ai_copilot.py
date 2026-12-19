"""Configurable AI Reading Copilot supporting Ollama, OpenAI-compatible, Gemini, and Anthropic."""

from __future__ import annotations

import json
import ssl
import urllib.error
import urllib.request
from typing import Any

try:
    import certifi
except ImportError:
    certifi = None  # type: ignore[assignment]


class CopilotError(Exception):
    """Structured error raised when AI Copilot request fails."""


def _ssl_context() -> ssl.SSLContext | None:
    if certifi is not None:
        return ssl.create_default_context(cafile=certifi.where())
    return ssl.create_default_context()


def _http_post_json(url: str, payload: dict[str, Any], headers: dict[str, str], timeout: int = 45) -> dict[str, Any]:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", **headers}, method="POST")
    ctx = _ssl_context() if url.startswith("https://") else None
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw)
    except urllib.error.HTTPError as e:
        err_body = ""
        try:
            err_body = e.read().decode("utf-8", errors="replace")[:400]
        except Exception:
            pass
        raise CopilotError(f"AI 服務回應錯誤 (HTTP {e.code})：{err_body or e.reason}") from e
    except urllib.error.URLError as e:
        raise CopilotError(f"無法連線至 AI 服務（{e.reason}），請確認服務是否已啟動或網址設定正確。") from e
    except TimeoutError as e:
        raise CopilotError("AI 回應逾時，請稍後再試或檢查模型負載。") from e
    except json.JSONDecodeError as e:
        raise CopilotError(f"AI 回應格式異常：{e}") from e


def _build_prompt(action: str, selected_text: str, question: str, book_title: str, chapter_title: str) -> str:
    ctx_header = f"書籍：《{book_title}》"
    if chapter_title:
        ctx_header += f"｜章節：{chapter_title}"

    excerpt = selected_text.strip()
    if action == "explain":
        return f"{ctx_header}\n\n請深入淺出地解析以下選取段落的核心涵義、背景脈絡或關鍵概念：\n\n「{excerpt}」"
    if action == "summarize":
        return f"{ctx_header}\n\n請用條列式精煉摘要以下內容的重點與論述脈絡：\n\n{excerpt}"
    if action == "translate":
        return f"{ctx_header}\n\n請將以下內容翻譯為流暢自然的繁體中文（保留專有名詞原文於括號內）：\n\n{excerpt}"
    # custom ask
    user_q = question.strip() or "請解析這段內容"
    if excerpt:
        return f"{ctx_header}\n\n參考段落：\n「{excerpt}」\n\n問題：{user_q}"
    return f"{ctx_header}\n\n問題：{user_q}"


def run_copilot(
    ai_cfg: dict[str, Any],
    *,
    action: str = "explain",
    selected_text: str = "",
    question: str = "",
    book_title: str = "",
    chapter_title: str = "",
) -> dict[str, str]:
    """Send prompt to configured AI provider and return {answer, provider, model}."""
    if not ai_cfg.get("enabled"):
        raise CopilotError("AI 閱讀副駕駛尚未啟用，請先於右上角設定中啟用並選擇服務提供者。")

    provider = (ai_cfg.get("provider") or "ollama").lower()
    model = (ai_cfg.get("model") or "").strip()
    base_url = (ai_cfg.get("base_url") or "").strip().rstrip("/")
    api_key = (ai_cfg.get("api_key") or "").strip()
    sys_prompt = (ai_cfg.get("system_prompt") or "你是一位博學且簡潔的閱讀副駕駛，請以繁體中文回答。").strip()
    user_prompt = _build_prompt(action, selected_text, question, book_title, chapter_title)

    if provider == "ollama":
        endpoint = f"{base_url or 'http://127.0.0.1:11434'}/api/chat"
        model = model or "qwen2.5:7b"
        data = _http_post_json(
            endpoint,
            {
                "model": model,
                "stream": False,
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            headers={},
        )
        answer = (data.get("message") or {}).get("content", "")
        if not answer:
            raise CopilotError("Ollama 未回傳內容，請確認模型名稱是否已下載。")
        return {"answer": answer.strip(), "provider": provider, "model": model}

    if provider == "openai":
        if not api_key and "127.0.0.1" not in base_url and "localhost" not in base_url:
            raise CopilotError("請填入 API Key。")
        endpoint = f"{base_url or 'https://api.openai.com/v1'}/chat/completions"
        if not endpoint.endswith("/chat/completions"):
            endpoint = f"{endpoint}/chat/completions"
        model = model or "gpt-4o-mini"
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        data = _http_post_json(
            endpoint,
            {
                "model": model,
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": 0.4,
            },
            headers=headers,
        )
        choices = data.get("choices") or []
        answer = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
        if not answer:
            raise CopilotError("OpenAI 相容服務未回傳有效內容。")
        return {"answer": answer.strip(), "provider": provider, "model": model}

    if provider == "gemini":
        if not api_key:
            raise CopilotError("請填入 Gemini API Key。")
        model = model or "gemini-2.5-flash"
        endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
        data = _http_post_json(
            endpoint,
            {
                "systemInstruction": {"parts": [{"text": sys_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            },
            headers={},
        )
        candidates = data.get("candidates") or []
        parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
        answer = "".join(p.get("text", "") for p in parts)
        if not answer:
            raise CopilotError("Gemini 未回傳有效內容。")
        return {"answer": answer.strip(), "provider": provider, "model": model}

    if provider == "anthropic":
        if not api_key:
            raise CopilotError("請填入 Anthropic API Key。")
        model = model or "claude-3-5-sonnet-latest"
        endpoint = f"{base_url or 'https://api.anthropic.com'}/v1/messages"
        data = _http_post_json(
            endpoint,
            {
                "model": model,
                "max_tokens": 1400,
                "system": sys_prompt,
                "messages": [{"role": "user", "content": user_prompt}],
            },
            headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"},
        )
        blocks = data.get("content") or []
        answer = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        if not answer:
            raise CopilotError("Anthropic 未回傳有效內容。")
        return {"answer": answer.strip(), "provider": provider, "model": model}

    raise CopilotError(f"不支援的 AI 提供者：{provider}")


def test_copilot_connection(ai_cfg: dict[str, Any]) -> dict[str, Any]:
    """Run a lightweight connectivity check against the configured provider."""
    cfg = dict(ai_cfg)
    cfg["enabled"] = True
    res = run_copilot(
        cfg,
        action="ask",
        question="請只回覆「連線成功」。",
        book_title="系統檢測",
    )
    return {"ok": True, "reply": res["answer"], "provider": res["provider"], "model": res["model"]}
