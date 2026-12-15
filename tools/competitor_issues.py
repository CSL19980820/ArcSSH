#!/usr/bin/env python3
"""Fetch and summarize competitor issues (t8y2/motty, binaricat/Netcatty, Eugeny/tabby)
for pain-point mining and feature gap analysis.

Usage examples:
    python3 tools/competitor_issues.py --out /tmp/competitor-issues
    python3 tools/competitor_issues.py --repo t8y2/motty --state all --out /tmp/competitor-issues
    python3 tools/competitor_issues.py --out /tmp/competitor-issues --summary
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REPOS = ("t8y2/motty", "binaricat/Netcatty", "Eugeny/tabby")
API = "https://api.github.com"
PER_PAGE = 100
WINDOW_LIMIT = 1000

PAIN_CATEGORIES = (
    ("ssh_reconnect_auth", re.compile(r"\b(ssh|reconnect|disconnect|keepalive|timeout|kbi|2fa|otp|fido|key|cert|agent|proxy|jump|bastion)\b", re.I)),
    ("sftp_transfer", re.compile(r"\b(sftp|scp|upload|download|transfer|resume|chmod|symlink|zmodem|trzsz|large file)\b", re.I)),
    ("terminal_ime_render", re.compile(r"\b(ime|cjk|chinese|japanese|input|font|emoji|osc|xterm|scrollback|cursor|ansi|color|theme|clipboard|paste)\b", re.I)),
    ("perf_memory_freeze", re.compile(r"\b(slow|lag|freeze|hang|memory|ram|cpu|leak|crash|startup|bundle|electron)\b", re.I)),
    ("sync_vault_security", re.compile(r"\b(sync|webdav|s3|gist|backup|vault|password|encrypt|keychain|lock|known_hosts)\b", re.I)),
    ("ai_mcp_automation", re.compile(r"\b(ai|mcp|agent|llm|copilot|claude|codex|command|script|snippet)\b", re.I)),
)


def request(path, params):
    url = API + path + "?" + urllib.parse.urlencode(params)
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "arcssh-competitor-issues",
    }
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = "Bearer " + token
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as reply:
                return json.load(reply), dict(reply.headers)
        except urllib.error.HTTPError as error:
            if error.code == 422:
                return None, {}
            if error.code in (403, 429) and attempt < 3:
                reset = int(error.headers.get("X-RateLimit-Reset", "0")) or 0
                wait = min(60, max(5, reset - time.time())) if reset else 15
                time.sleep(wait)
                continue
            raise SystemExit(f"{url}: HTTP {error.code} {error.reason}")
        except urllib.error.URLError as error:
            if attempt == 3:
                raise SystemExit(f"{url}: {error.reason}")
            time.sleep(3)
    raise SystemExit(f"{url}: retries exhausted")


def fetch_window(repo, state, label, since):
    collected = []
    for page in range(1, WINDOW_LIMIT // PER_PAGE + 1):
        params = {
            "state": state,
            "per_page": PER_PAGE,
            "page": page,
            "sort": "updated",
            "direction": "asc",
        }
        if label:
            params["labels"] = label
        if since:
            params["since"] = since
        batch, headers = request(f"/repos/{repo}/issues", params)
        if not batch:
            break
        collected.extend(batch)
        print(f"  {repo} page {page}: {len(collected)} raw", file=sys.stderr, flush=True)
        if len(batch) < PER_PAGE:
            break
        remaining = headers.get("X-RateLimit-Remaining")
        if remaining is not None and int(remaining) < 3:
            raise SystemExit("GitHub API rate limit nearly exhausted; set GITHUB_TOKEN and rerun")
        time.sleep(0.3)
    return collected, len(collected) >= WINDOW_LIMIT


def fetch(repo, state, label, max_issues=0):
    out, seen, since = [], set(), None
    while True:
        batch, truncated = fetch_window(repo, state, label, since)
        fresh = [item for item in batch if item["number"] not in seen]
        seen.update(item["number"] for item in fresh)
        out.extend(fresh)
        if max_issues > 0 and len(out) >= max_issues:
            return out[:max_issues]
        if not truncated:
            return out
        newest = max(item["updated_at"] for item in batch)
        if since is not None and newest <= since:
            raise SystemExit(f"{repo}: {len(batch)} issues share timestamp {since}; narrow with --label")
        since = newest
        time.sleep(0.3)


def slim(items):
    keep = []
    for item in items:
        if "pull_request" in item:
            continue
        keep.append({
            "number": item["number"],
            "title": item["title"],
            "state": item["state"],
            "state_reason": item.get("state_reason"),
            "created_at": item["created_at"],
            "updated_at": item.get("updated_at"),
            "closed_at": item.get("closed_at"),
            "comments": item["comments"],
            "reactions": (item.get("reactions") or {}).get("total_count", 0),
            "labels": [label["name"] for label in item.get("labels", [])],
            "author": (item.get("user") or {}).get("login"),
            "body": item.get("body") or "",
        })
    keep.sort(key=lambda issue: issue["number"])
    return keep


def classify_pain_points(issues):
    counts = {name: 0 for name, _ in PAIN_CATEGORIES}
    for issue in issues:
        text = f"{issue.get('title', '')}\n{issue.get('body', '')[:1200]}"
        for name, pattern in PAIN_CATEGORIES:
            if pattern.search(text):
                counts[name] += 1
    return sorted(counts.items(), key=lambda pair: -pair[1])


def summarize(directory):
    if not os.path.isdir(directory):
        raise SystemExit(f"summary directory not found: {directory}")
    for name in sorted(os.listdir(directory)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(directory, name), "r", encoding="utf-8-sig") as fh:
            issues = json.load(fh)
        states = {}
        reasons = {}
        labels = {}
        for issue in issues:
            st = issue.get("state")
            states[st] = states.get(st, 0) + 1
            rs = issue.get("state_reason")
            reasons[rs] = reasons.get(rs, 0) + 1
            for lbl in issue.get("labels", []):
                labels[lbl] = labels.get(lbl, 0) + 1
        top_labels = sorted(labels.items(), key=lambda pair: -pair[1])[:10]
        pain_counts = classify_pain_points(issues)
        top_reacted = sorted(issues, key=lambda x: -(x.get("reactions", 0) + x.get("comments", 0)))[:5]

        print(f"=== {name}: {len(issues)} issues | states={states} | closed_reason={reasons}")
        print("  top labels  : " + ", ".join(f"{k}={v}" for k, v in top_labels))
        print("  pain topics : " + ", ".join(f"{k}={v}" for k, v in pain_counts))
        if top_reacted:
            print("  hot issues  :")
            for item in top_reacted:
                print(f"    #{item['number']} (+{item.get('reactions', 0)}/{item.get('comments', 0)}c): {item['title']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", action="append", choices=REPOS, help="repeatable; default all three repos")
    parser.add_argument("--state", default="all", choices=("open", "closed", "all"))
    parser.add_argument("--label", help="optional label filter")
    parser.add_argument("--max", type=int, default=0, help="optional cap of raw items per repo (0 = unlimited)")
    parser.add_argument("--out", default="/tmp/arcssh-competitor-issues", help="output directory")
    parser.add_argument("--summary", action="store_true", help="print pain-point summary from --out")
    args = parser.parse_args()

    if args.summary:
        summarize(args.out)
        return

    os.makedirs(args.out, exist_ok=True)
    for repo in args.repo or REPOS:
        print(f"{repo}: fetching {args.state} issues" + (f" labeled {args.label}" if args.label else ""),
              file=sys.stderr, flush=True)
        issues = slim(fetch(repo, args.state, args.label, args.max))
        path = os.path.join(args.out, repo.replace("/", "-").lower() + ".json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(issues, handle, ensure_ascii=False, indent=1)
        print(f"{repo}: {len(issues)} issues -> {path}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
