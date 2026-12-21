from types import SimpleNamespace


class _Request:
    pass


def resolve_cmd(type_name):
    commands = {
        "feed.PullFeedCardsRequest": (1000, "feed"),
        "chats.PullChatsByIdsRequest": (64, "chats"),
    }
    cmd, kind = commands[type_name]
    return cmd, _Request, SimpleNamespace(kind=kind)


def request_from_dict(_request_class, data):
    return SimpleNamespace(data=data)


def build_packet(cmd, request_id, req_msg=None, req_bytes=None):
    return SimpleNamespace(cmd=cmd, cid=request_id, request=req_msg, payload=req_bytes or b"")


def response_to_dict(response_class, _payload):
    if response_class.kind == "feed":
        return {
            "cards": [{"id": 1, "type": 1}, {"id": 2, "type": 1}],
            "chats": {},
            "nextCursor": 0,
        }
    if response_class.kind == "chats":
        return {"chats": {}}
    raise ValueError("unexpected response fixture")
