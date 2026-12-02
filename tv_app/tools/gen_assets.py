#!/usr/bin/env python3
"""Bundle PSStats TV assets (HTML, CSS, JS, locales, icons) into a C header."""

import base64
import json
import pathlib
import re
import sys

LANGUAGES = {
    "en": "English",
    "es": "Español",
    "pt-BR": "Português (Brasil)",
    "zh-CN": "简体中文",
    "ru": "Русский",
    "ar": "العربية",
    "tr": "Türkçe",
    "id": "Bahasa Indonesia",
    "fr": "Français",
    "de": "Deutsch",
    "it": "Italiano",
    "fa": "فارسی",
}

LOCALE_KEYS = {
    "member.pair_title",
    "member.connected",
    "member.not_connected",
    "member.pair_intro",
    "member.pending_intro",
    "member.switch_player",
    "member.unlink",
    "tv.code",
    "tv.scan",
    "tv.expired",
    "tv.remaining",
    "tv.synced",
}

METAL = {
    "platinum": ("#d9faff", "#68d8ff", "#4977d0"),
    "gold": ("#fff2b1", "#e8b64d", "#925c1b"),
    "silver": ("#edf5ff", "#b0becf", "#646d81"),
    "bronze": ("#ffdecd", "#cf8f6f", "#845340"),
}

GLYPHS = {
    "back": '<path d="m14.8 4.6-7.4 7.4 7.4 7.4"/>',
    "right": '<path d="m9 5.5 6.5 6.5L9 18.5"/>',
    "trophy": '<path d="M7 3.5h10v5.7a5 5 0 0 1-10 0zM7 5.5H3.3v2.2a4.2 4.2 0 0 0 4.2 4.2m9.5-6.4h3.7v2.2a4.2 4.2 0 0 1-4.2 4.2M12 14.2v4.5M8.6 21h6.8l-1.4-2.3h-4z"/>',
    "clock": '<circle cx="12" cy="12" r="8.4"/><path d="M12 6.9v5.5l3.1 1.8"/>',
    "games": '<path d="M3 4h7v7H3zm11 0h7v7h-7zM3 15h7v6H3z"/><path d="M15 15.4h4a2 2 0 0 1 2 1.7l.6 3.1c.2 1-.5 1.5-1.3.8l-1.5-1.5h-3.5L13.8 21c-.7.6-1.4.1-1.2-.8l.6-3.1a2 2 0 0 1 1.8-1.7Z"/>',
}


def cup_svg(grade: str, size: int = 32) -> str:
    c = METAL[grade]
    if grade == "platinum":
        form = (
            '<circle cx="12" cy="8.3" r="6.6"/>'
            '<path d="M5.2 9.1c.2 4 2.6 6.3 4.6 8.7l-.5 2.4h5.4l-.5-2.4c2-2.4 4.4-4.7 4.6-8.7l-2.3 3.1-4.5 2.4-4.5-2.4Z"/>'
            f'<path d="m12 3.2 1.2 3.6 3.3 1.5-3.3 1.2-1.2 3-1.2-3-3.2-1.2 3.2-1.5Z" fill="{c[0]}" stroke="none"/>'
        )
    else:
        form = (
            '<path d="M5.5 4.3h13c-.1 6.5-2.1 10.1-5.4 11l-.2 2.1 1.2 2.6h-4.2l1.2-2.6-.2-2.1c-3.3-.9-5.3-4.5-5.4-11Z"/>'
            f'<path d="M5.6 5.4H3.2c0 4.2 1.2 6.3 4.6 7.3m10.6-7.3h2.4c0 4.2-1.2 6.3-4.6 7.3" fill="none" stroke="{c[1]}" stroke-width="1.3"/>'
        )
    return (
        f'<svg class="cup" width="{size}" height="{size}" viewBox="0 0 24 24" aria-hidden="true" '
        f'fill="url(#cup-{grade})" stroke="{c[2]}" stroke-width=".65">{form}<path d="M8.3 20h7.4l1 1.8H7.3Z"/></svg>'
    )


def glyph_svg(name: str, size: int = 24) -> str:
    directional = ' data-directional="true"' if name in ("right", "back") else ""
    return (
        f'<svg aria-hidden="true" class="ui-icon" data-icon="{name}"{directional} '
        f'width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
        f'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">{GLYPHS[name]}</svg>'
    )


def trophy_defs_svg() -> str:
    grads = "".join(
        f'<linearGradient id="cup-{k}" x1="0" y1="0" x2="1" y2=".85" gradientUnits="objectBoundingBox">'
        f'<stop stop-color="{c[2]}"/><stop offset=".35" stop-color="{c[0]}"/>'
        f'<stop offset=".58" stop-color="{c[1]}"/><stop offset="1" stop-color="{c[2]}"/></linearGradient>'
        for k, c in METAL.items()
    )
    return f'<svg class="svg-defs" aria-hidden="true" width="0" height="0"><defs>{grads}</defs></svg>'


def format_c_array(name: str, data: bytes) -> str:
    lines = [f"static const unsigned char {name}[] = {{"]
    for i in range(0, len(data), 16):
        chunk = ", ".join(f"0x{b:02x}" for b in data[i : i + 16])
        lines.append(f"    {chunk},")
    lines.append("};")
    lines.append(f"static const size_t {name}_len = {len(data)}u;")
    return "\n".join(lines)


def strip_esm_exports(js_text: str, marker: str) -> str:
    return re.sub(rf"\bexport\s+(?={marker})", "", js_text)


def sanitize_classic_js(lib_js: str, qr_raw: str) -> tuple[str, str]:
    """Convert ESM sources into classic-script JS compatible with PS5 WebKit."""
    lib_js = strip_esm_exports(lib_js, r"function\s+makeLibrary")
    # Avoid ES2018+ / ES2020 parse-time syntax errors on older PS5 WebKit builds.
    lib_js = lib_js.replace('String(s ?? "")', 'String(s != null ? s : "")')
    lib_js = lib_js.replace(
        '.replace(/[™®©]/gu, "")',
        '.replace(/[\\u2122\\u00ae\\u00a9]/g, "")',
    )
    lib_js = lib_js.replace(
        '.replace(/[\\s\\p{P}\\p{S}]+/gu, "")',
        '.replace(_psStripRe, "")',
    )
    lib_js = (
        'var _psStripRe; try { _psStripRe = new RegExp("[\\\\s\\\\p{P}\\\\p{S}]+", "gu"); } '
        'catch (e) { _psStripRe = /[\\s\\-_.:,!?\'"()\\[\\]{}\\/\\\\]+/g; }\n'
        + lib_js
    )
    lib_js = lib_js.replace("raw.trophies?.setName", "(raw.trophies && raw.trophies.setName)")
    lib_js = lib_js.replace("game.trophies?.total", "(game.trophies && game.trophies.total)")
    lib_js = lib_js.replace("tr?.supported", "(tr && tr.supported)")
    lib_js = lib_js.replace("tr?.total", "(tr && tr.total)")

    qr_raw = re.sub(r"\bexport\s+default\s+qrcode\s*;", "", qr_raw)
    qr_raw = re.sub(r"\bexport\s+const\s+stringToBytes\s*=.*;", "", qr_raw)
    qr_raw = re.sub(r"^\s*export\s+", "", qr_raw, flags=re.MULTILINE)
    return lib_js, qr_raw


def main() -> int:
    if len(sys.argv) != 4:
        print("Usage: gen_assets.py <repo_root> <version> <out.h>", file=sys.stderr)
        return 2

    repo = pathlib.Path(sys.argv[1])
    version = sys.argv[2]
    out_path = pathlib.Path(sys.argv[3])

    display_dir = repo / "companion" / "display"
    tv_web = repo / "tv_app" / "web"
    server_dir = repo / "server"

    icon_192 = (server_dir / "icons" / "icon-192.png").read_bytes()
    icon_512 = (server_dir / "icons" / "icon-512.png").read_bytes()
    logo_data_url = "data:image/png;base64," + base64.b64encode(icon_192).decode("ascii")

    css_bytes = (
        (display_dir / "screen.css").read_text(encoding="utf-8")
        + "\n"
        + (tv_web / "tv_extra.css").read_text(encoding="utf-8")
    ).encode("utf-8")

    html_bytes = (
        (tv_web / "index.html")
        .read_text(encoding="utf-8")
        .replace("{{TROPHY_DEFS}}", trophy_defs_svg())
        .encode("utf-8")
    )

    packs = {}
    for code in LANGUAGES:
        raw_pack = json.loads((server_dir / "locales" / f"{code}.json").read_text(encoding="utf-8"))
        packs[code] = {
            k: v
            for k, v in raw_pack.items()
            if k.startswith("games.") or k.startswith("ui.") or k in LOCALE_KEYS
        }

    bundle = {
        "version": version,
        "languages": LANGUAGES,
        "packs": packs,
        "images": {
            "logo": logo_data_url,
            "cups": {g: cup_svg(g, 32) for g in METAL},
            "glyphs": {k: glyph_svg(k, 24) for k in GLYPHS},
        },
    }

    lib_js, qr_raw = sanitize_classic_js(
        (server_dir / "library.js").read_text(encoding="utf-8"),
        (server_dir / "vendor" / "qrcode.js").read_text(encoding="utf-8"),
    )
    screen_js = (tv_web / "screen_tv.js").read_text(encoding="utf-8")

    app_js_str = "\n".join(
        [
            "(function () {",
            "  'use strict';",
            "  var makeLibrary = (function () {",
            lib_js,
            "    return makeLibrary;",
            "  })();",
            "  var qrcode = (function () {",
            qr_raw,
            "    return qrcode;",
            "  })();",
            screen_js,
            f"  var BUNDLE = {json.dumps(bundle, ensure_ascii=False)};",
            "  startDisplay(document.getElementById('app'), makeLibrary, qrcode, BUNDLE);",
            "})();",
        ]
    )
    if re.search(r"^\s*export\b", app_js_str, re.MULTILINE):
        raise ValueError("Bundled app.js still contains an unstripped ES module export")
    app_js = app_js_str.encode("utf-8")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    header = "\n\n".join(
        [
            "#ifndef PSSTATS_TV_ASSETS_H",
            "#define PSSTATS_TV_ASSETS_H",
            "#include <stddef.h>",
            format_c_array("tv_index_html", html_bytes),
            format_c_array("tv_app_css", css_bytes),
            format_c_array("tv_app_js", app_js),
            format_c_array("tv_icon_192_png", icon_192),
            format_c_array("tv_icon_512_png", icon_512),
            "#endif",
            "",
        ]
    )
    out_path.write_text(header, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
