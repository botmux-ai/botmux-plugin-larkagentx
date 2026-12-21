"""No-network client fixture: every response is a real cmd=1 wire packet."""


def _varint(value):
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _field(number, wire):
    return _varint((number << 3) | wire)


def _bytes(number, value):
    return _field(number, 2) + _varint(len(value)) + value


def _cmd5922_payload():
    # map<int64,string> entry: numeric chat 2 -> oc_target
    entry = _field(1, 0) + _varint(2) + _bytes(2, b"oc_target")
    return _bytes(1, entry)


class LarkClient:
    def __init__(self, auth):
        self.auth = auth

    def _gateway_post(self, packet):
        payload = _cmd5922_payload() if packet.cmd == 5922 else b"\x00"
        # Real HTTP gateway behavior under test: generic response cmd=1, not the
        # request command echo. cid remains correlated and status is successful.
        return b"".join((
            _field(3, 0) + _varint(1),
            _field(4, 0) + _varint(0),
            _bytes(6, packet.cid.encode("utf-8")),
            _bytes(5, payload),
        ))

    def close(self):
        pass
