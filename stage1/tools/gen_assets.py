#!/usr/bin/env python3
"""Generate embedded C arrays for PSStats Stage 1 HTML and PNG icon."""

import base64
import pathlib
import sys


def format_c_array(name: str, data: bytes) -> str:
    lines = [f"static const unsigned char {name}[] = {{"]
    for i in range(0, len(data), 16):
        chunk = ", ".join(f"0x{b:02x}" for b in data[i : i + 16])
        lines.append(f"    {chunk},")
    lines.append("};")
    lines.append(f"static const size_t {name}_len = {len(data)}u;")
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) != 6:
        print(
            "Usage: gen_assets.py <index.html> <icon-192.png> <icon-512.png> <version> <out.h>",
            file=sys.stderr,
        )
        return 2

    html_path = pathlib.Path(sys.argv[1])
    icon_192_path = pathlib.Path(sys.argv[2])
    icon_512_path = pathlib.Path(sys.argv[3])
    version = sys.argv[4]
    out_path = pathlib.Path(sys.argv[5])

    icon_192_bytes = icon_192_path.read_bytes()
    icon_512_bytes = icon_512_path.read_bytes()
    icon_b64 = base64.b64encode(icon_192_bytes).decode("ascii")
    icon_data_url = f"data:image/png;base64,{icon_b64}"

    html_text = html_path.read_text(encoding="utf-8")
    html_rendered = (
        html_text.replace("{{LOGO_DATA_URL}}", icon_data_url)
        .replace("{{VERSION}}", version)
    )
    html_bytes = html_rendered.encode("utf-8")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    header = "\n\n".join(
        [
            "#ifndef PSSTATS_STAGE1_ASSETS_H",
            "#define PSSTATS_STAGE1_ASSETS_H",
            "#include <stddef.h>",
            format_c_array("stage1_index_html", html_bytes),
            format_c_array("stage1_icon_png", icon_192_bytes),
            format_c_array("stage1_tile_icon_png", icon_512_bytes),
            "#endif",
            "",
        ]
    )
    out_path.write_text(header, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
