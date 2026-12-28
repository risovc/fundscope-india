#!/usr/bin/env python3
"""Zero-dependency Google Gemini REST API client with Google Search Grounding.

Uses Python 3 standard library only (`urllib.request`, `json`, `re`, `time`).
Reads `GEMINI_API_KEY` and optional `GEMINI_MODEL` (default: `gemini-2.5-flash`).
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

DEFAULT_MODEL = "gemini-flash-latest"
BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"


def extract_json_object(raw_text: str) -> dict[str, Any]:
    """Robustly extract a JSON object from LLM text (strips markdown fences/commentary)."""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("Empty response from Gemini.")

    # Strip ```json ... ``` fences if present
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if fenced:
        text = fenced.group(1).strip()

    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    # Fallback: slice from first '{' to last '}'
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(text[start : end + 1])
        if isinstance(parsed, dict):
            return parsed

    raise ValueError(f"Could not parse JSON object from Gemini output: {text[:300]}")


class GeminiClient:
    """Minimal Gemini REST client supporting native Google Search grounding."""

    def __init__(self, api_key: str | None = None, model: str | None = None) -> None:
        self.api_key = (api_key or os.environ.get("GEMINI_API_KEY") or "").strip()
        self.model = (model or os.environ.get("GEMINI_MODEL") or DEFAULT_MODEL).strip()
        if not self.api_key:
            raise ValueError("GEMINI_API_KEY environment variable is required.")

    def _build_payload(
        self,
        system_prompt: str,
        user_prompt: str,
        use_google_search: bool,
        temperature: float,
    ) -> bytes:
        payload: dict[str, Any] = {
            "systemInstruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "generationConfig": {
                "temperature": temperature,
                "maxOutputTokens": 8192,
            },
        }
        if use_google_search:
            payload["tools"] = [{"google_search": {}}]
        else:
            payload["generationConfig"]["responseMimeType"] = "application/json"
        return json.dumps(payload).encode("utf-8")

    def generate_json(
        self,
        system_prompt: str,
        user_prompt: str,
        use_google_search: bool = True,
        temperature: float = 0.2,
        max_retries: int = 3,
        timeout: int = 180,
    ) -> tuple[dict[str, Any], list[dict[str, str]]]:
        """Call Gemini and return `(parsed_json, grounding_sources)`.

        If Google Search grounding times out repeatedly, automatically falls
        back on the final attempt to direct structured JSON generation so a
        slow search sub-call does not abort the 7-workflow pipeline.
        """
        url = f"{BASE_URL}/{urllib.parse.quote(self.model)}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self.api_key,
        }

        last_err: Exception | None = None
        active_search = use_google_search
        for attempt in range(max_retries):
            body = self._build_payload(system_prompt, user_prompt, active_search, temperature)
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                candidates = data.get("candidates") or []
                if not candidates:
                    raise RuntimeError(f"Gemini returned no candidates: {json.dumps(data)[:400]}")
                cand = candidates[0]
                parts = (cand.get("content") or {}).get("parts") or []
                text = "\n".join(str(p.get("text", "")) for p in parts if p.get("text"))
                parsed = extract_json_object(text)

                # Extract grounding citations if returned by Google Search tool
                sources: list[dict[str, str]] = []
                gm = cand.get("groundingMetadata") or {}
                for chunk in gm.get("groundingChunks") or []:
                    web = chunk.get("web") or {}
                    if web.get("uri"):
                        sources.append({"title": web.get("title") or web["uri"], "url": web["uri"]})
                return parsed, sources
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")[:400]
                last_err = RuntimeError(f"Gemini HTTP {exc.code}: {err_body}")
                if exc.code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                    time.sleep(3 * (attempt + 1))
                    continue
                raise last_err
            except Exception as exc:
                last_err = exc
                is_timeout = isinstance(exc, TimeoutError) or "timed out" in str(exc).lower()
                if attempt < max_retries - 1:
                    if is_timeout and active_search and attempt == max_retries - 2:
                        print(
                            f"WARN: Gemini grounded request timed out after {timeout}s; "
                            "retrying final attempt in direct JSON mode without Google Search.",
                            flush=True,
                        )
                        active_search = False
                    time.sleep(2 * (attempt + 1))
                    continue
                raise

        raise RuntimeError(f"Gemini call failed after retries: {last_err}")
