"""Independent parser for the outer gateway Packet wire fixture."""


def _varint(data, offset):
    value = 0
    shift = 0
    while True:
        byte = data[offset]
        offset += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, offset
        shift += 7


class Packet:
    def __init__(self, cmd, status, cid, payload):
        self.cmd = cmd
        self.status = status
        self.cid = cid
        self.payload = payload

    @classmethod
    def FromString(cls, data):
        values = {}
        offset = 0
        while offset < len(data):
            tag, offset = _varint(data, offset)
            number, wire = tag >> 3, tag & 7
            if wire == 0:
                value, offset = _varint(data, offset)
            elif wire == 2:
                size, offset = _varint(data, offset)
                value = data[offset:offset + size]
                offset += size
            else:
                raise ValueError("unsupported fixture wire type")
            values[number] = value
        return cls(
            cmd=values.get(3, 0),
            status=values.get(4, 0),
            cid=(values.get(6) or b"").decode("utf-8"),
            payload=values.get(5) or b"",
        )
