import importlib.util
from pathlib import Path
import shlex

spec = importlib.util.spec_from_file_location("ssh_transport", Path(__file__).parents[1] / "scripts/ssh_transport.py")
transport = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transport)


def test_work_hop_preserves_remote_quoting_and_strict_host_checks(monkeypatch):
  monkeypatch.setattr(transport.socket, "gethostbyname_ex", lambda host: (host, [], ["136.243.39.253"]))
  remote = "docker ps --format '{{json .}}'"
  direct = transport.ssh_argv("136.243.39.253", remote)
  via = transport.ssh_argv("136.243.39.253", remote, True)
  assert direct[-1] == remote
  assert via[-2] == "work" and shlex.split(via[-1]) == direct
  assert "-oStrictHostKeyChecking=yes" in direct and "-oStrictHostKeyChecking=yes" in via
  assert "-oBatchMode=yes" in direct and "-oBatchMode=yes" in via


def test_danger_alias_always_runs_production_ssh_from_work(monkeypatch):
  monkeypatch.setattr(transport.socket, "gethostbyname_ex", lambda host: (host, [], ["88.99.66.169"]))
  argv = transport.ssh_argv("danger", "true")
  assert argv[-2] == "work"
  assert shlex.split(argv[-1])[-2:] == ["root@danger", "true"]
