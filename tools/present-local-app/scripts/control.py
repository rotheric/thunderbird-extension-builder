#!/usr/bin/env python3
"""Execute Playwright operations against the presented page. Read JavaScript from stdin."""
import json
import socket
import sys

with socket.socket(socket.AF_UNIX) as client:
    client.connect(sys.argv[1])
    client.sendall(sys.stdin.buffer.read())
    client.shutdown(socket.SHUT_WR)
    reply = json.load(client.makefile())
if "error" in reply:
    sys.exit(reply["error"])
print(json.dumps(reply.get("result"), ensure_ascii=False, indent=2))
