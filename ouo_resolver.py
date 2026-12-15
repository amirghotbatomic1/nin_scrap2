#!/usr/bin/env python3
"""
ouo.io / ouo.press short-link resolver (used by nswpedia_scraper.cjs / sync_games.cjs)

Technique (works as of Dec 2026):
  1. Browser-TLS impersonation (Safari 18.4) passes Cloudflare on ouo.io & ouo.press.
  2. Collect hidden *_token inputs from the ouo.press landing page.
  3. Harvest a reCAPTCHA v3 token for ouo's sitekey via the anchor/reload trick.
  4. POST to /go/<code>, fall back to /xreallcygo/<code> -> 302 Location = destination.

Requirements: pip install curl_cffi requests

Usage:
  python3 ouo_resolver.py <code_or_url> [<code_or_url> ...]
  # prints a JSON object: { "<code>": "<destination url or null>", ... }

  python3 ouo_resolver.py --check
  # prints {"ok": true} if dependencies are available
"""
import re
import sys
import time
import json

try:
    from curl_cffi import requests as creq
    import requests as pyreq
except ImportError:
    if "--check" in sys.argv:
        print(json.dumps({"ok": False, "error": "missing deps"}))
    else:
        print(json.dumps({}))
    sys.exit(0)

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15"
ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"

RECAPTCHA_ANCHOR = (
    "https://www.google.com/recaptcha/api2/anchor?ar=1"
    "&k=6Lcr1ncUAAAAAH3cghg6cOTPGARa8adOf-y9zv2x"
    "&co=aHR0cHM6Ly9vdW8ucHJlc3M6NDQz&hl=en"
    "&v=pCoGBhjs9s8EhFOHJFe8cqis&size=invisible&cb=ahgyd1gkfkhe"
)

_recaptcha_cache = {"token": None, "ts": 0}


def recaptcha_v3():
    """Harvest an invisible reCAPTCHA v3 response token (cached ~50s)."""
    now = time.time()
    if _recaptcha_cache["token"] and now - _recaptcha_cache["ts"] < 50:
        return _recaptcha_cache["token"]

    a = pyreq.get(RECAPTCHA_ANCHOR, headers={"User-Agent": UA}, timeout=30)
    tok = re.search(r'"recaptcha-token" value="(.*?)"', a.text)
    if not tok:
        raise RuntimeError("no recaptcha-token in anchor response")
    params = RECAPTCHA_ANCHOR.split("anchor?")[1]
    p = dict(kv.split("=", 1) for kv in params.split("&"))
    rr = pyreq.post(
        "https://www.google.com/recaptcha/api2/reload?k=" + p["k"],
        data={"v": p["v"], "c": tok.group(1), "k": p["k"], "co": p["co"], "reason": "q"},
        headers={"User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded"},
        timeout=30,
    )
    m = re.search(r'"rresp","(.*?)"', rr.text)
    if not m:
        raise RuntimeError("no rresp in recaptcha reload response")
    _recaptcha_cache["token"] = m.group(1)
    _recaptcha_cache["ts"] = now
    return _recaptcha_cache["token"]


def resolve_once(code, session):
    """Single resolution attempt. Raises on hard failure."""
    r = session.get(
        "https://ouo.io/" + code,
        headers={"Accept": ACCEPT, "Referer": "https://www.google.com/"},
        allow_redirects=False,
        timeout=30,
    )
    if r.status_code == 403:
        raise RuntimeError("ouo.io blocked (403)")

    r2 = session.get(
        "https://ouo.press/" + code,
        headers={"Accept": ACCEPT, "Referer": "https://ouo.io/" + code},
        allow_redirects=False,
        timeout=30,
    )
    if r2.status_code != 200:
        raise RuntimeError("ouo.press returned %s" % r2.status_code)

    html = r2.text
    data = {}
    for m in re.finditer(r'<input[^>]*name="([^"]*token[^"]*)"[^>]*value="([^"]*)"', html):
        data[m.group(1)] = m.group(2)
    if "_token" not in data:
        raise RuntimeError("no _token found in ouo.press page")

    data["x-token"] = recaptcha_v3()
    post = "&".join("%s=%s" % (k, v) for k, v in data.items())

    next_url = "https://ouo.io/go/" + code
    for attempt in range(3):
        time.sleep(1.2)
        pr = session.post(
            next_url,
            data=post,
            headers={
                "Accept": ACCEPT,
                "Content-Type": "application/x-www-form-urlencoded",
                "Referer": "https://ouo.io/" + code,
            },
            allow_redirects=False,
            timeout=30,
        )
        loc = pr.headers.get("location", "")
        if loc:
            return loc
        next_url = "https://ouo.io/xreallcygo/" + code
    raise RuntimeError("no 302 after POST retries")


def normalize_code(arg):
    arg = arg.strip()
    if arg.startswith("http"):
        code = arg.rstrip("/").split("?")[0].split("/").pop()
    else:
        code = arg
    return code


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if "--check" in sys.argv:
        try:
            s = creq.Session(impersonate="safari184", verify=False)
            s.close()
            print(json.dumps({"ok": True}))
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}))
        return

    codes = [normalize_code(a) for a in args if a.strip()]
    out = {}
    if not codes:
        print(json.dumps(out))
        return

    max_attempts = 3
    pending = list(dict.fromkeys(codes))
    session = None
    for attempt in range(1, max_attempts + 1):
        if not pending:
            break
        try:
            if session is None:
                session = creq.Session(impersonate="safari184", verify=False)
        except Exception as e:
            print("session error: %s" % e, file=sys.stderr)
            break
        still_pending = []
        for code in pending:
            try:
                out[code] = resolve_once(code, session) or None
                time.sleep(1.5)
            except Exception as e:
                if attempt == max_attempts:
                    out[code] = None
                    print("ERR %s: %s" % (code, e), file=sys.stderr)
                else:
                    still_pending.append(code)
                    print("retry %s (attempt %d): %s" % (code, attempt, e), file=sys.stderr)
                    time.sleep(5)
        pending = still_pending
        if pending:
            # recreate session between rounds (fresh TLS + cookies)
            try:
                session.close()
            except Exception:
                pass
            session = None
    if session:
        try:
            session.close()
        except Exception:
            pass

    for code in pending:
        out[code] = None

    print(json.dumps(out))


if __name__ == "__main__":
    main()
