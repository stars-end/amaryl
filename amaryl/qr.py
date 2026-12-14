"""Pure-Python QR Code encoder (ISO/IEC 18004, Byte mode, EC Level L, versions 1-10).

Zero external dependencies: renders compact UTF-8 half-block QR codes for
terminal pairing (`amaryl pair`).
"""

from __future__ import annotations

# GF(256) log/exp tables with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator(ec_len: int) -> list[int]:
    poly = [1]
    for i in range(ec_len):
        factor = [1, _GF_EXP[i]]
        nxt = [0] * (len(poly) + 1)
        for j, p in enumerate(poly):
            for k, f in enumerate(factor):
                nxt[j + k] ^= _gf_mul(p, f)
        poly = nxt
    return poly


def _rs_encode(data: list[int], ec_len: int) -> list[int]:
    gen = _rs_generator(ec_len)
    res = list(data) + [0] * ec_len
    for i in range(len(data)):
        coef = res[i]
        if coef != 0:
            for j in range(len(gen)):
                res[i + j] ^= _gf_mul(gen[j], coef)
    return res[len(data) :]


# (version, total_data_cw, ec_per_block, group1_blocks, group1_data_cw, group2_blocks, group2_data_cw, remainder_bits)
_VERSION_SPECS_L: list[tuple[int, int, int, int, int, int, int, int]] = [
    (1, 19, 7, 1, 19, 0, 0, 0),
    (2, 34, 10, 1, 34, 0, 0, 7),
    (3, 55, 15, 1, 55, 0, 0, 7),
    (4, 80, 20, 1, 80, 0, 0, 7),
    (5, 108, 26, 1, 108, 0, 0, 7),
    (6, 136, 18, 2, 68, 0, 0, 7),
    (7, 156, 20, 2, 78, 0, 0, 0),
    (8, 194, 24, 2, 97, 0, 0, 0),
    (9, 232, 30, 2, 116, 0, 0, 0),
    (10, 274, 18, 2, 68, 2, 69, 0),
]

_ALIGNMENT_COORDS: dict[int, list[int]] = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
}


def _select_version(byte_len: int) -> tuple[int, int, int, int, int, int, int, int]:
    for spec in _VERSION_SPECS_L:
        ver, data_cw, *_ = spec
        cc_bits = 8 if ver <= 9 else 16
        # 4-bit mode + cc_bits + 8*byte_len + up to 4-bit terminator
        needed_bits = 4 + cc_bits + byte_len * 8
        if needed_bits <= data_cw * 8:
            return spec
    raise ValueError(f"QR payload too long ({byte_len} bytes; max 271 bytes)")


def _encode_data_codewords(payload: bytes, spec: tuple[int, int, int, int, int, int, int, int]) -> list[int]:
    ver, data_cw, *_ = spec
    cc_bits = 8 if ver <= 9 else 16
    bits: list[int] = []

    def _push(val: int, width: int) -> None:
        for shift in range(width - 1, -1, -1):
            bits.append((val >> shift) & 1)

    _push(0b0100, 4)  # Byte mode
    _push(len(payload), cc_bits)
    for b in payload:
        _push(b, 8)
    term = min(4, data_cw * 8 - len(bits))
    _push(0, term)
    while len(bits) % 8 != 0:
        bits.append(0)
    codewords = [
        sum(bits[i + k] << (7 - k) for k in range(8))
        for i in range(0, len(bits), 8)
    ]
    pad_bytes = (0xEC, 0x11)
    idx = 0
    while len(codewords) < data_cw:
        codewords.append(pad_bytes[idx % 2])
        idx += 1
    return codewords


def _interleave_blocks(
    codewords: list[int],
    spec: tuple[int, int, int, int, int, int, int, int],
) -> list[int]:
    _, _, ec_len, g1_cnt, g1_len, g2_cnt, g2_len, _ = spec
    data_blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []
    pos = 0
    for count, length in ((g1_cnt, g1_len), (g2_cnt, g2_len)):
        for _ in range(count):
            blk = codewords[pos : pos + length]
            pos += length
            data_blocks.append(blk)
            ec_blocks.append(_rs_encode(blk, ec_len))
    out: list[int] = []
    max_data = max(len(b) for b in data_blocks)
    for i in range(max_data):
        for blk in data_blocks:
            if i < len(blk):
                out.append(blk[i])
    for i in range(ec_len):
        for blk in ec_blocks:
            out.append(blk[i])
    return out


def _bch_format_bits(mask_id: int) -> int:
    # EC Level L = 01
    data = (0b01 << 3) | mask_id
    rem = data << 10
    gen = 0b10100110111
    for bit in range(14, 9, -1):
        if rem & (1 << bit):
            rem ^= gen << (bit - 10)
    return ((data << 10) | rem) ^ 0b101010000010010


def _bch_version_bits(version: int) -> int:
    rem = version << 12
    gen = 0b1111100100101
    for bit in range(17, 11, -1):
        if rem & (1 << bit):
            rem ^= gen << (bit - 12)
    return (version << 12) | rem


def _build_base_matrix(version: int) -> tuple[list[list[bool | None]], list[list[bool]]]:
    size = 17 + 4 * version
    mat: list[list[bool | None]] = [[None] * size for _ in range(size)]
    reserved: list[list[bool]] = [[False] * size for _ in range(size)]

    def _set(r: int, c: int, val: bool) -> None:
        mat[r][c] = val
        reserved[r][c] = True

    def _place_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if 0 <= r < size and 0 <= c < size:
                    if 0 <= dr <= 6 and 0 <= dc <= 6:
                        dark = (
                            dr in (0, 6)
                            or dc in (0, 6)
                            or (2 <= dr <= 4 and 2 <= dc <= 4)
                        )
                        _set(r, c, dark)
                    else:
                        _set(r, c, False)

    _place_finder(0, 0)
    _place_finder(0, size - 7)
    _place_finder(size - 7, 0)

    # Alignment patterns
    coords = _ALIGNMENT_COORDS[version]
    for r0 in coords:
        for c0 in coords:
            if reserved[r0][c0]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = abs(dr) == 2 or abs(dc) == 2 or (dr == 0 and dc == 0)
                    _set(r0 + dr, c0 + dc, dark)

    # Timing patterns
    for i in range(8, size - 8):
        val = i % 2 == 0
        if not reserved[6][i]:
            _set(6, i, val)
        if not reserved[i][6]:
            _set(i, 6, val)

    # Dark module
    _set(size - 8, 8, True)

    # Reserve format info areas
    for i in range(9):
        if i != 6:
            reserved[8][i] = True
            reserved[i][8] = True
    for i in range(8):
        reserved[8][size - 1 - i] = True
        reserved[size - 1 - i][8] = True

    # Version info for v >= 7
    if version >= 7:
        vbits = _bch_version_bits(version)
        for i in range(18):
            bit = bool((vbits >> i) & 1)
            r = i // 3
            c = size - 11 + (i % 3)
            _set(r, c, bit)
            _set(c, r, bit)

    return mat, reserved


def _apply_format_info(mat: list[list[bool]], mask_id: int) -> None:
    size = len(mat)
    fmt = _bch_format_bits(mask_id)
    for i in range(6):
        bit = bool((fmt >> i) & 1)
        mat[8][i] = bit
        mat[size - 1 - i][8] = bit
    mat[8][7] = bool((fmt >> 6) & 1)
    mat[size - 7][8] = bool((fmt >> 6) & 1)
    mat[8][8] = bool((fmt >> 7) & 1)
    mat[8][size - 8] = bool((fmt >> 7) & 1)
    mat[7][8] = bool((fmt >> 8) & 1)
    mat[8][size - 7] = bool((fmt >> 8) & 1)
    for i in range(9, 15):
        bit = bool((fmt >> i) & 1)
        mat[14 - i][8] = bit
        mat[8][size - 15 + i] = bit


def _mask_cond(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask_id == 5:
        return (r * c) % 2 + (r * c) % 3 == 0
    if mask_id == 6:
        return ((r * c) % 2 + (r * c) % 3) % 2 == 0
    return ((r + c) % 2 + (r * c) % 3) % 2 == 0


def _penalty_score(mat: list[list[bool]]) -> int:
    size = len(mat)
    score = 0
    # Rule 1: 5+ consecutive same-color modules in row/col
    for line_is_row in (True, False):
        for i in range(size):
            run_color = None
            run_len = 0
            for j in range(size):
                val = mat[i][j] if line_is_row else mat[j][i]
                if val == run_color:
                    run_len += 1
                else:
                    if run_len >= 5:
                        score += 3 + (run_len - 5)
                    run_color = val
                    run_len = 1
            if run_len >= 5:
                score += 3 + (run_len - 5)
    # Rule 2: 2x2 same-color blocks
    for r in range(size - 1):
        for c in range(size - 1):
            v = mat[r][c]
            if mat[r][c + 1] == v and mat[r + 1][c] == v and mat[r + 1][c + 1] == v:
                score += 3
    # Rule 3: finder-like 1:1:3:1:1 patterns
    p1 = [True, False, True, True, True, False, True, False, False, False, False]
    p2 = [False, False, False, False, True, False, True, True, True, False, True]
    for i in range(size):
        row = mat[i]
        col = [mat[r][i] for r in range(size)]
        for c in range(size - 10):
            if row[c : c + 11] in (p1, p2):
                score += 40
            if col[c : c + 11] in (p1, p2):
                score += 40
    # Rule 4: dark ratio
    dark = sum(1 for row in mat for v in row if v)
    pct = (dark * 100) // (size * size)
    prev5 = abs(pct - (pct % 5) - 50) // 5
    next5 = abs(pct + (5 - pct % 5) - 50) // 5
    score += min(prev5, next5) * 10
    return score


def encode_qr_matrix(text: str) -> list[list[bool]]:
    """Encode `text` into a 2D boolean matrix (True = dark module)."""
    payload = text.encode("utf-8")
    spec = _select_version(len(payload))
    ver = spec[0]
    remainder = spec[7]
    data_cw = _encode_data_codewords(payload, spec)
    final_cw = _interleave_blocks(data_cw, spec)
    bits: list[bool] = []
    for cw in final_cw:
        for shift in range(7, -1, -1):
            bits.append(bool((cw >> shift) & 1))
    bits.extend([False] * remainder)

    base, reserved = _build_base_matrix(ver)
    size = len(base)
    # Place data bits in zig-zag columns right-to-left
    bit_idx = 0
    col = size - 1
    upward = True
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for c in (col, col - 1):
                if not reserved[r][c]:
                    base[r][c] = bits[bit_idx] if bit_idx < len(bits) else False
                    bit_idx += 1
        upward = not upward
        col -= 2

    best_mat: list[list[bool]] | None = None
    best_score = 10**9
    for mask_id in range(8):
        cand: list[list[bool]] = []
        for r in range(size):
            row_out: list[bool] = []
            for c in range(size):
                val = bool(base[r][c])
                if not reserved[r][c] and _mask_cond(mask_id, r, c):
                    val = not val
                row_out.append(val)
            cand.append(row_out)
        _apply_format_info(cand, mask_id)
        sc = _penalty_score(cand)
        if sc < best_score:
            best_score = sc
            best_mat = cand
    assert best_mat is not None
    return best_mat


def render_qr_ascii(text: str, *, quiet: int = 2) -> str:
    """Render a compact UTF-8 half-block QR code for terminal display."""
    mat = encode_qr_matrix(text)
    size = len(mat)
    total = size + quiet * 2
    padded = [[False] * total for _ in range(total)]
    for r in range(size):
        for c in range(size):
            padded[r + quiet][c + quiet] = mat[r][c]

    lines: list[str] = []
    for r in range(0, total, 2):
        top = padded[r]
        bot = padded[r + 1] if r + 1 < total else [False] * total
        # Invert colors for light-background / dark-background compatibility:
        # '█' = both dark (or light depending on terminal), actually on dark terminals
        # standard QR scanners read white-on-black or black-on-white; using dark modules
        # as spaces on white quiet zone OR '█' for light background: standard terminal QR
        # (like qrencode -t ANSIUTF8) uses white background (█) and dark modules (' ').
        chars = []
        for t, b in zip(top, bot):
            if not t and not b:
                chars.append("█")
            elif not t and b:
                chars.append("▀")
            elif t and not b:
                chars.append("▄")
            else:
                chars.append(" ")
        lines.append("".join(chars))
    return "\n".join(lines)
