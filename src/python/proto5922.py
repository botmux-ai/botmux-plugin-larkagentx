"""Raw protobuf codec for chats.PullChatOpenIDByIdsRequest (cmd 5922).

The actual LarkAgentX/Open-Lark proto schema is:
  repeated int64 chat_id_list = 1;
  map<int64, string> chat_open_id_info = 1;
It converts numeric chat IDs to oc_ IDs. Resolving an oc_ therefore requires
bounded candidate discovery (feed/cmd82/cmd64) followed by this reverse map.
"""
from __future__ import annotations

from dataclasses import dataclass


class ProtobufDecodeError(ValueError):
    pass


def encode_varint(value: int) -> bytes:
    if not isinstance(value, int) or value < 0:
        raise ValueError("varint must be a non-negative integer")
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def decode_varint(data: bytes, offset: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        if offset >= len(data):
            raise ProtobufDecodeError("truncated varint")
        byte = data[offset]
        offset += 1
        if shift == 63 and byte > 1:
            raise ProtobufDecodeError("varint overflow")
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, offset
    raise ProtobufDecodeError("varint is too long")


def encode_pull_chat_open_id_by_ids_request(chat_ids: list[str | int]) -> bytes:
    """Encode repeated int64 field 1 in unpacked proto2 form (max safe batch 50)."""
    if not chat_ids or len(chat_ids) > 50:
        raise ValueError("chat_ids must contain 1..50 items")
    out = bytearray()
    seen: set[int] = set()
    for raw in chat_ids:
        text = str(raw)
        if not text.isdigit():
            raise ValueError("chat id must be a numeric int64 string")
        value = int(text)
        if value <= 0 or value > 0x7FFFFFFFFFFFFFFF or value in seen:
            if value in seen:
                continue
            raise ValueError("chat id must be a positive signed int64")
        seen.add(value)
        out += b"\x08" + encode_varint(value)
    return bytes(out)


def _skip_field(data: bytes, offset: int, wire_type: int) -> int:
    if wire_type == 0:
        _, offset = decode_varint(data, offset)
        return offset
    if wire_type == 1:
        offset += 8
    elif wire_type == 2:
        length, offset = decode_varint(data, offset)
        offset += length
    elif wire_type == 5:
        offset += 4
    else:
        raise ProtobufDecodeError(f"unsupported protobuf wire type {wire_type}")
    if offset > len(data):
        raise ProtobufDecodeError("truncated protobuf field")
    return offset


def decode_chat_open_id_map(data: bytes) -> dict[str, str]:
    """Decode map<int64,string>; JSON-safe decimal keys are returned."""
    offset = 0
    result: dict[str, str] = {}
    while offset < len(data):
        key, offset = decode_varint(data, offset)
        field_number, wire_type = key >> 3, key & 7
        if field_number == 0:
            raise ProtobufDecodeError("invalid field number zero")
        if field_number != 1:
            offset = _skip_field(data, offset, wire_type)
            continue
        if wire_type != 2:
            raise ProtobufDecodeError("chat_open_id_info must be length-delimited")
        length, offset = decode_varint(data, offset)
        end = offset + length
        if end > len(data):
            raise ProtobufDecodeError("truncated map entry")
        entry_key: int | None = None
        entry_value: str | None = None
        while offset < end:
            entry_tag, offset = decode_varint(data, offset)
            entry_field, entry_wire = entry_tag >> 3, entry_tag & 7
            if entry_field == 1 and entry_wire == 0:
                entry_key, offset = decode_varint(data, offset)
            elif entry_field == 2 and entry_wire == 2:
                size, offset = decode_varint(data, offset)
                value_end = offset + size
                if value_end > end:
                    raise ProtobufDecodeError("truncated map string")
                try:
                    entry_value = data[offset:value_end].decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise ProtobufDecodeError("map string is not UTF-8") from exc
                offset = value_end
            else:
                offset = _skip_field(data, offset, entry_wire)
        if offset != end:
            raise ProtobufDecodeError("map entry overruns its boundary")
        if entry_key is not None and entry_value is not None:
            result[str(entry_key)] = entry_value
    return result


@dataclass(frozen=True)
class RawField:
    number: int
    wire_type: int
    value: int | bytes


def iter_fields(data: bytes):
    """Small strict iterator used by tests and lightweight response adapters."""
    offset = 0
    while offset < len(data):
        key, offset = decode_varint(data, offset)
        number, wire_type = key >> 3, key & 7
        if number == 0:
            raise ProtobufDecodeError("invalid field number zero")
        if wire_type == 0:
            value, offset = decode_varint(data, offset)
            yield RawField(number, wire_type, value)
        elif wire_type == 2:
            length, offset = decode_varint(data, offset)
            end = offset + length
            if end > len(data):
                raise ProtobufDecodeError("truncated bytes field")
            yield RawField(number, wire_type, data[offset:end])
            offset = end
        else:
            start = offset
            offset = _skip_field(data, offset, wire_type)
            yield RawField(number, wire_type, data[start:offset])
