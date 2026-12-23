"""Build SSH commands while preserving remote quoting and host verification."""

import shlex
import socket


def ssh_argv(host, remote_command, via_work=False):
  options = ["-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10"]
  inner = ["ssh", *options, "root@" + host, remote_command]
  danger = "88.99.66.169" in socket.gethostbyname_ex(host)[2]
  if via_work or danger:
    return ["ssh", *options, "work", shlex.join(inner)]
  return inner
