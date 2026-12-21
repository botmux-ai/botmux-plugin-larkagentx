from types import SimpleNamespace


class LarkAuth:
    def __init__(self, account_id=None):
        self.account_id = account_id or "default"
        self.cookies = {"session": "fixture-only"}
        self.app_key = "fixture-app"
        self.user_id = "42"
        self.region = SimpleNamespace(file_host="https://fixture.invalid")
