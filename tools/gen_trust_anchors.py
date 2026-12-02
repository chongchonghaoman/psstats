#!/usr/bin/env python3
"""Generate BearSSL trust_anchors.h from PEM certificates in a directory."""

import base64
import glob
import os
import re
import sys


OID_RSA = (1, 2, 840, 113549, 1, 1, 1)
OID_EC = (1, 2, 840, 10045, 2, 1)
OID_CURVES = {
    (1, 2, 840, 10045, 3, 1, 7): "BR_EC_secp256r1",
    (1, 3, 132, 0, 34): "BR_EC_secp384r1",
    (1, 3, 132, 0, 35): "BR_EC_secp521r1",
}
OID_BASIC_CONSTRAINTS = (2, 5, 29, 19)


def read_tlv(data: bytes, offset: int):
    if offset >= len(data):
        raise ValueError("unexpected EOF in DER")
    tag = data[offset]
    pos = offset + 1
    if (tag & 0x1F) == 0x1F:
        raise ValueError("high-tag-number form unsupported")
    if pos >= len(data):
        raise ValueError("unexpected EOF reading length")
    lb = data[pos]
    pos += 1
    if lb < 0x80:
        length = lb
    else:
        num = lb & 0x7F
        if num == 0 or pos + num > len(data):
            raise ValueError("invalid DER length")
        length = int.from_bytes(data[pos : pos + num], "big")
        pos += num
    end = pos + length
    if end > len(data):
        raise ValueError("DER element truncated")
    return tag, data[offset:end], data[pos:end], end


def iter_tlvs(content: bytes):
    off = 0
    while off < len(content):
        tag, raw, val, off = read_tlv(content, off)
        yield tag, raw, val


def decode_oid(val: bytes):
    if not val:
        raise ValueError("empty OID")
    first = val[0]
    arcs = [first // 40, first % 40]
    cur = 0
    for b in val[1:]:
        cur = (cur << 7) | (b & 0x7F)
        if (b & 0x80) == 0:
            arcs.append(cur)
            cur = 0
    return tuple(arcs)


def strip_der_uint(val: bytes) -> bytes:
    out = val.lstrip(b"\x00")
    return out if out else b"\x00"


def parse_cert(der: bytes):
    tag, _, cert_val, end = read_tlv(der, 0)
    if tag != 0x30 or end != len(der):
        raise ValueError("expected top-level SEQUENCE")
    parts = list(iter_tlvs(cert_val))
    if len(parts) < 3 or parts[0][0] != 0x30:
        raise ValueError("invalid Certificate structure")
    tbs_items = list(iter_tlvs(parts[0][2]))
    idx = 0
    if tbs_items and tbs_items[0][0] == 0xA0:
        idx = 1  # optional version [0]
    # serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
    if len(tbs_items) < idx + 6:
        raise ValueError("TBSCertificate too short")
    subject_raw = tbs_items[idx + 4][1]
    spki_tag, _, spki_val = tbs_items[idx + 5]
    if spki_tag != 0x30:
        raise ValueError("invalid SubjectPublicKeyInfo")

    spki_parts = list(iter_tlvs(spki_val))
    if len(spki_parts) != 2 or spki_parts[0][0] != 0x30 or spki_parts[1][0] != 0x03:
        raise ValueError("unexpected SPKI fields")

    alg_parts = list(iter_tlvs(spki_parts[0][2]))
    if not alg_parts or alg_parts[0][0] != 0x06:
        raise ValueError("missing SPKI algorithm OID")
    alg_oid = decode_oid(alg_parts[0][2])

    bitstr = spki_parts[1][2]
    if not bitstr or bitstr[0] != 0:
        raise ValueError("unsupported BIT STRING unused bits")
    pk_bytes = bitstr[1:]

    is_ca = False
    for tag, _, val in tbs_items[idx + 6 :]:
        if tag == 0xA3:
            ext_seq = list(iter_tlvs(val))
            if ext_seq and ext_seq[0][0] == 0x30:
                for etag, _, eval_ in iter_tlvs(ext_seq[0][2]):
                    if etag != 0x30:
                        continue
                    efields = list(iter_tlvs(eval_))
                    if efields and efields[0][0] == 0x06 and decode_oid(efields[0][2]) == OID_BASIC_CONSTRAINTS:
                        octets = efields[-1][2]
                        bc_tag, _, bc_val, _ = read_tlv(octets, 0)
                        if bc_tag == 0x30:
                            bc_fields = list(iter_tlvs(bc_val))
                            if bc_fields and bc_fields[0][0] == 0x01 and bc_fields[0][2] != b"\x00":
                                is_ca = True

    if alg_oid == OID_RSA:
        rtag, _, rval, rend = read_tlv(pk_bytes, 0)
        if rtag != 0x30 or rend != len(pk_bytes):
            raise ValueError("invalid RSAPublicKey")
        rfields = list(iter_tlvs(rval))
        if len(rfields) != 2 or rfields[0][0] != 0x02 or rfields[1][0] != 0x02:
            raise ValueError("invalid RSA key integers")
        return {
            "dn": subject_raw,
            "is_ca": is_ca,
            "type": "rsa",
            "n": strip_der_uint(rfields[0][2]),
            "e": strip_der_uint(rfields[1][2]),
        }
    if alg_oid == OID_EC:
        if len(alg_parts) < 2 or alg_parts[1][0] != 0x06:
            raise ValueError("missing EC curve OID")
        curve_oid = decode_oid(alg_parts[1][2])
        if curve_oid not in OID_CURVES:
            raise ValueError(f"unsupported EC curve OID: {curve_oid}")
        return {
            "dn": subject_raw,
            "is_ca": is_ca,
            "type": "ec",
            "curve": OID_CURVES[curve_oid],
            "q": pk_bytes,
        }
    raise ValueError(f"unsupported SPKI OID: {alg_oid}")


def fmt_c_bytes(name: str, data: bytes) -> str:
    lines = [f"static const unsigned char {name}[] = {{"]
    for i in range(0, len(data), 12):
        chunk = ", ".join(f"0x{b:02x}" for b in data[i : i + 12])
        lines.append(f"\t{chunk},")
    lines.append("};")
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) != 3:
        print(f"Usage: {sys.argv[0]} <certs_dir> <out_header>", file=sys.stderr)
        return 1

    certs_dir, out_header = sys.argv[1], sys.argv[2]
    pem_paths = sorted(glob.glob(os.path.join(certs_dir, "*.pem")))
    if not pem_paths:
        raise SystemExit(f"No .pem files found in {certs_dir}")

    anchors = []
    for p in pem_paths:
        with open(p, "r", encoding="utf-8") as f:
            text = f.read()
        blocks = re.findall(
            r"-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----",
            text,
            re.DOTALL,
        )
        if not blocks:
            raise SystemExit(f"No certificate blocks in {p}")
        for b in blocks:
            der = base64.b64decode("".join(b.split()))
            info = parse_cert(der)
            info["source"] = os.path.basename(p)
            anchors.append(info)

    out_lines = [
        "/* Auto-generated by tools/gen_trust_anchors.py. Do not edit. */",
        "#ifndef PS5STATS_TRUST_ANCHORS_H",
        "#define PS5STATS_TRUST_ANCHORS_H",
        "",
        "#include <stddef.h>",
        '#include "bearssl_x509.h"',
        "",
    ]

    ta_entries = []
    for idx, a in enumerate(anchors):
        out_lines.append(f"/* Anchor {idx}: {a['source']} ({a['type'].upper()}, ca={a['is_ca']}) */")
        out_lines.append(fmt_c_bytes(f"TA_DN_{idx}", a["dn"]))
        flags = "BR_X509_TA_CA" if a["is_ca"] else "0"
        if a["type"] == "rsa":
            out_lines.append(fmt_c_bytes(f"TA_RSA_N_{idx}", a["n"]))
            out_lines.append(fmt_c_bytes(f"TA_RSA_E_{idx}", a["e"]))
            entry = (
                "\t{\n"
                f"\t\t{{ (unsigned char *)TA_DN_{idx}, sizeof(TA_DN_{idx}) }},\n"
                f"\t\t{flags},\n"
                "\t\t{\n"
                "\t\t\tBR_KEYTYPE_RSA,\n"
                f"\t\t\t{{ .rsa = {{ (unsigned char *)TA_RSA_N_{idx}, sizeof(TA_RSA_N_{idx}), "
                f"(unsigned char *)TA_RSA_E_{idx}, sizeof(TA_RSA_E_{idx}) }} }}\n"
                "\t\t}\n"
                "\t}"
            )
        else:
            out_lines.append(fmt_c_bytes(f"TA_EC_Q_{idx}", a["q"]))
            entry = (
                "\t{\n"
                f"\t\t{{ (unsigned char *)TA_DN_{idx}, sizeof(TA_DN_{idx}) }},\n"
                f"\t\t{flags},\n"
                "\t\t{\n"
                "\t\t\tBR_KEYTYPE_EC,\n"
                f"\t\t\t{{ .ec = {{ {a['curve']}, (unsigned char *)TA_EC_Q_{idx}, sizeof(TA_EC_Q_{idx}) }} }}\n"
                "\t\t}\n"
                "\t}"
            )
        out_lines.append("")
        ta_entries.append(entry)

    out_lines.append("static const br_x509_trust_anchor PS5STATS_TRUST_ANCHORS[] = {")
    out_lines.append(",\n".join(ta_entries))
    out_lines.append("};")
    out_lines.append("")
    out_lines.append(f"#define PS5STATS_TRUST_ANCHORS_NUM {len(anchors)}u")
    out_lines.append("")
    out_lines.append("#endif")
    out_lines.append("")

    os.makedirs(os.path.dirname(os.path.abspath(out_header)), exist_ok=True)
    with open(out_header, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out_lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
