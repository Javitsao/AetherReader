"""Traditional <-> Simplified Chinese conversion using macOS CoreFoundation + Taiwan phrasing."""

from __future__ import annotations

import ctypes
import ctypes.util
import re
from functools import lru_cache

VALID_MODES = frozenset({"off", "s2t", "s2twp", "t2s"})

# Keys are post-Simplified-to-Traditional character strings; longest-match-first is applied.
TAIWAN_PHRASES: dict[str, str] = {
    "集成開發環境": "整合開發環境",
    "筆記本電腦": "筆記型電腦",
    "神經網絡": "類神經網路",
    "應用程序": "應用程式",
    "人工智能": "人工智慧",
    "虛擬現實": "虛擬實境",
    "增強現實": "擴增實境",
    "智能手機": "智慧型手機",
    "操作系統": "作業系統",
    "搜索引擎": "搜尋引擎",
    "用戶體驗": "使用者體驗",
    "用戶界面": "使用者介面",
    "技術支持": "技術支援",
    "數據支持": "資料支援",
    "提供支持": "提供支援",
    "代碼質量": "程式碼品質",
    "空氣質量": "空氣品質",
    "開源項目": "開源專案",
    "項目管理": "專案管理",
    "宇宙飛船": "太空船",
    "台式電腦": "桌上型電腦",
    "桌上型機": "桌上型電腦",
    "平板電腦": "平板電腦",
    "電子郵件": "電子郵件",
    "文字處理": "文書處理",
    "數據庫": "資料庫",
    "服務器": "伺服器",
    "文件夾": "資料夾",
    "程序員": "程式設計師",
    "主程序": "主程式",
    "子程序": "子程式",
    "小程序": "小程式",
    "源代碼": "原始碼",
    "字節碼": "位元組碼",
    "超鏈接": "超連結",
    "打印機": "印表機",
    "無線網": "無線網路",
    "兼容性": "相容性",
    "分辨率": "解析度",
    "字符串": "字串",
    "字符集": "字元集",
    "哈希表": "雜湊表",
    "寫字樓": "辦公大樓",
    "公交車": "公車",
    "出租車": "計程車",
    "摩托車": "機車",
    "自行車": "腳踏車",
    "方便面": "泡麵",
    "馬鈴薯": "馬鈴薯",
    "西紅柿": "番茄",
    "冰激凌": "冰淇淋",
    "創可貼": "OK繃",
    "宇航員": "太空人",
    "激光器": "雷射器",
    "攝像頭": "攝影機",
    "筆記本": "筆記本",
    "計算機": "電腦",
    "高質量": "高品質",
    "高水平": "高水準",
    "刷新率": "更新率",
    "軟件": "軟體",
    "硬件": "硬體",
    "內存": "記憶體",
    "硬盤": "硬碟",
    "數據": "資料",
    "網絡": "網路",
    "信息": "資訊",
    "界面": "介面",
    "默認": "預設",
    "鼠標": "滑鼠",
    "屏幕": "螢幕",
    "代碼": "程式碼",
    "視頻": "影片",
    "音頻": "音訊",
    "鏈接": "連結",
    "算法": "演算法",
    "博客": "部落格",
    "緩存": "快取",
    "線程": "執行緒",
    "進程": "行程",
    "激活": "啟用",
    "刷新": "重新整理",
    "激光": "雷射",
    "打印": "列印",
    "光標": "游標",
    "字節": "位元組",
    "比特": "位元",
    "寬帶": "寬頻",
    "兼容": "相容",
    "優化": "最佳化",
    "調試": "除錯",
    "移動端": "行動端",
    "用戶": "使用者",
    "賬戶": "帳號",
    "賬號": "帳號",
    "登錄": "登入",
    "矢量": "向量",
    "交互": "互動",
    "實時": "即時",
    "在線": "線上",
    "芯片": "晶片",
    "顯卡": "顯示卡",
    "主板": "主機板",
    "優盤": "隨身碟",
    "U盤": "隨身碟",
    "光盤": "光碟",
    "軟盤": "軟碟",
    "話筒": "麥克風",
    "文本": "文字",
    "文檔": "文件",
    "字符": "字元",
    "數組": "陣列",
    "隊列": "佇列",
    "遞歸": "遞迴",
    "異步": "非同步",
    "並發": "並行",
    "死鎖": "死結",
    "接口": "介面",
    "類庫": "類別庫",
    "模塊": "模組",
    "組件": "元件",
    "插件": "外掛",
    "郵箱": "信箱",
    "地鐵": "捷運",
    "土豆": "馬鈴薯",
    "菠蘿": "鳳梨",
    "酸奶": "優格",
    "外賣": "外送",
    "航天": "航太",
    "納米": "奈米",
    "千米": "公里",
    "厘米": "公分",
    "毫米": "公釐",
    "台式機": "桌上型電腦",
    "計算器": "計算機",
    "頭髮": "頭髮",
}

_TW_REGEX = re.compile(
    "|".join(re.escape(k) for k in sorted(TAIWAN_PHRASES.keys(), key=len, reverse=True))
)

_CF = None
_K_CF_UTF8 = 0x08000100


def _load_cf():
    global _CF
    if _CF is not None:
        return _CF
    lib_path = ctypes.util.find_library("CoreFoundation")
    if not lib_path:
        _CF = False
        return False
    cf = ctypes.CDLL(lib_path)
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringCreateMutableCopy.restype = ctypes.c_void_p
    cf.CFStringCreateMutableCopy.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p]
    cf.CFStringTransform.restype = ctypes.c_bool
    cf.CFStringTransform.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_bool]
    cf.CFStringGetMaximumSizeForEncoding.restype = ctypes.c_long
    cf.CFStringGetMaximumSizeForEncoding.argtypes = [ctypes.c_long, ctypes.c_uint32]
    cf.CFStringGetLength.restype = ctypes.c_long
    cf.CFStringGetLength.argtypes = [ctypes.c_void_p]
    cf.CFStringGetCString.restype = ctypes.c_bool
    cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    _CF = cf
    return _CF


def _cf_transform(text: str, transform_name: str) -> str:
    if not text:
        return text
    cf = _load_cf()
    if not cf:
        return text
    s_ref = cf.CFStringCreateWithCString(None, text.encode("utf-8"), _K_CF_UTF8)
    if not s_ref:
        return text
    m_ref = cf.CFStringCreateMutableCopy(None, 0, s_ref)
    t_ref = cf.CFStringCreateWithCString(None, transform_name.encode("utf-8"), _K_CF_UTF8)
    try:
        if not m_ref or not t_ref:
            return text
        ok = cf.CFStringTransform(m_ref, None, t_ref, False)
        if not ok:
            return text
        max_len = cf.CFStringGetMaximumSizeForEncoding(cf.CFStringGetLength(m_ref), _K_CF_UTF8) + 1
        buf = ctypes.create_string_buffer(max(16, max_len))
        if cf.CFStringGetCString(m_ref, buf, len(buf), _K_CF_UTF8):
            return buf.value.decode("utf-8", errors="replace")
        return text
    finally:
        for ref in (s_ref, m_ref, t_ref):
            if ref:
                cf.CFRelease(ref)


def _apply_taiwan_phrases(text: str) -> str:
    return _TW_REGEX.sub(lambda m: TAIWAN_PHRASES[m.group(0)], text)


@lru_cache(maxsize=4096)
def _convert_cached(text: str, mode: str) -> str:
    return _convert_uncached(text, mode)


def _convert_uncached(text: str, mode: str) -> str:
    if not text or mode not in VALID_MODES or mode == "off":
        return text
    if mode == "s2t":
        return _cf_transform(text, "Simplified-Traditional")
    if mode == "s2twp":
        trad = _cf_transform(text, "Simplified-Traditional")
        return _apply_taiwan_phrases(trad)
    if mode == "t2s":
        return _cf_transform(text, "Traditional-Simplified")
    return text


def convert_text(text: str, mode: str) -> str:
    """Convert plain text between Simplified and Traditional Chinese."""
    if not text or mode not in VALID_MODES or mode == "off":
        return text
    if len(text) <= 256:
        return _convert_cached(text, mode)
    return _convert_uncached(text, mode)


_TAG_RE = re.compile(r"(<[^>]+>)")
_ENTITY_SPLIT_RE = re.compile(r"(&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);)")
_TAG_NAME_RE = re.compile(r"^<\s*(/?)\s*([a-zA-Z0-9:-]+)")
_SKIP_TAGS = frozenset({"script", "style", "code", "pre", "svg"})


def convert_html(html: str, mode: str) -> str:
    """Convert text nodes inside HTML while preserving tags, attributes, entities, and code blocks."""
    if not html or mode not in VALID_MODES or mode == "off":
        return html

    parts = _TAG_RE.split(html)
    out: list[str] = []
    skip_stack: list[str] = []

    for part in parts:
        if not part:
            continue
        if part.startswith("<") and part.endswith(">"):
            out.append(part)
            m = _TAG_NAME_RE.match(part)
            if m and not part.endswith("/>"):
                is_close = bool(m.group(1))
                tag = m.group(2).lower()
                if tag in _SKIP_TAGS:
                    if not is_close:
                        skip_stack.append(tag)
                    elif skip_stack and skip_stack[-1] == tag:
                        skip_stack.pop()
        elif skip_stack:
            out.append(part)
        else:
            if "&" in part:
                chunks = _ENTITY_SPLIT_RE.split(part)
                for chunk in chunks:
                    if not chunk:
                        continue
                    if chunk.startswith("&") and chunk.endswith(";") and _ENTITY_SPLIT_RE.fullmatch(chunk):
                        out.append(chunk)
                    else:
                        out.append(convert_text(chunk, mode))
            else:
                out.append(convert_text(part, mode))
    return "".join(out)
