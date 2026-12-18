"""Evaluate one preregistered, fixed probability shrink; no database writes."""

import argparse
from datetime import UTC, datetime
import gzip
import hashlib
import json
from pathlib import Path
import pickle

import numpy as np
from punks_predictor import pipeline
from evaluate_probability import (
  load_frame, fit_predict, served_probabilities, metrics, paired_interval,
  fresh_probability_window,
)


def main():
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument("snapshot", type=Path)
  parser.add_argument("--phase", choices=["development", "final"], required=True)
  parser.add_argument("--previous-report", type=Path, required=True)
  parser.add_argument("--preflight", type=Path, required=True)
  parser.add_argument("--development-report", type=Path)
  parser.add_argument("--output", type=Path, required=True)
  args = parser.parse_args()
  if args.phase == "final":
    if not args.development_report:
      parser.error("Final scoring requires an accepted development report")
    development = json.loads(args.development_report.read_text())
    assert development["phase"] == "development" and development["accepted"]
    assert development["snapshotSha256"] == hashlib.sha256(args.snapshot.read_bytes()).hexdigest()
    assert development["evaluatorSha256"] == hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
  pre = json.loads(args.preflight.read_text())
  sha = hashlib.sha256(Path(pipeline.__file__).read_bytes()).hexdigest()
  assert pre["passed"] and pre["sourceMatchesDeployedGit"]
  assert pre["activeRun"]["model_version"] == "punks-24h-v0.1.2" and pre["pipelineSha256"] == sha
  with gzip.open(args.snapshot, "rb") as stream:
    payload = pickle.load(stream)
  frame = load_frame(args.snapshot, payload)
  day = 86400
  if args.phase == "development":
    windows = [(payload["cutoff"] - ago*day, payload["cutoff"] - (ago-60)*day) for ago in [270, 210, 150]]
  else:
    windows = [fresh_probability_window(json.loads(args.previous_report.read_text()), payload["cutoff"])]
  report = {"phase": args.phase, "candidate": "fixed-0.8-long-horizon-shrink",
    "snapshotSha256": hashlib.sha256(args.snapshot.read_bytes()).hexdigest(),
    "pipelineSha256": sha, "evaluatorSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    "baseEvaluatorSha256": hashlib.sha256(Path(__file__).with_name("evaluate_probability.py").read_bytes()).hexdigest(),
    "folds": []}
  for start, end in windows:
    assert end > start and end + 30*day <= payload["cutoff"]
    hold, raw, counts = fit_predict(frame, start, end, "incumbent")
    base = served_probabilities(raw, "punks-24h-v0.1.2")
    candidate = base.copy()
    candidate[:, 1:] *= 0.8
    candidate = np.round(pipeline.coherent_probability_curve(candidate), 6)
    before, after = metrics(hold, base), metrics(hold, candidate)
    comparison = paired_interval(hold, base, candidate)
    gates = {"day1": after["sold24h"]["brier"] <= before["sold24h"]["brier"]*1.01,
      "otherHorizons": all(after[k]["brier"] <= before[k]["brier"]*1.05 for k in ["sold_7d", "sold_30d"]),
      "cohorts": all(after["askCohorts"][k]["meanBrier"] <= v["meanBrier"]*1.05
        for k, v in before["askCohorts"].items() if v["n"] >= 30),
      "outputInvariants": bool(np.isfinite(candidate).all() and np.all((0 <= candidate) & (candidate <= 1))
        and np.all(np.diff(candidate, axis=1) >= 0))}
    report["folds"].append({"start": datetime.fromtimestamp(start, UTC).isoformat(),
      "end": datetime.fromtimestamp(end, UTC).isoformat(), "distinctPunks": int(hold.punk_id.nunique()),
      "trainRows": counts, "incumbent": before, "candidate": after, "comparison": comparison,
      "worthwhileGain": after["meanBrier"] <= before["meanBrier"]*0.99, "regressionGates": gates})
  folds = report["folds"]
  report["accepted"] = (all(all(f["regressionGates"].values()) for f in folds)
    and (sum(f["worthwhileGain"] for f in folds) >= 2 if args.phase == "development"
      else folds[0]["worthwhileGain"] and folds[0]["comparison"]["dailyBlockBootstrap95"][1] < 0))
  args.output.write_text(json.dumps(report, indent=2) + "\n")
  print(json.dumps({"phase": args.phase, "accepted": report["accepted"], "folds": [
    {k: f[k] for k in ["start", "end", "worthwhileGain", "regressionGates", "comparison"]} for f in folds]}), flush=True)


if __name__ == "__main__":
  main()
