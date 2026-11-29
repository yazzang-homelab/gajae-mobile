#!/usr/bin/env python3
"""Lists and revokes the team's development certificates on App Store Connect.

Each `appstore` run signs its archive with Xcode automatic signing on a fresh GitHub runner, whose empty
keychain makes xcodebuild create a new Apple Development certificate every time. Left on the account,
those certificates pile up until Apple's limit fails the next archive (#134).

  list                      every certificate, and the hand-made profiles that use it
  revoke --id ID [--id ..]  the given development certificates, after review of `list`; refuses the whole
                            request if any of them is not a development certificate or a hand-made
                            profile uses it
  snapshot --out FILE       the ids of the development certificates on the account now (before the archive)
  revoke-new --since FILE   development certificates created since FILE whose content is in this machine's
                            keychain: the ones this run created (after the export)

A hand-made profile is one Xcode does not manage, such as the OTA profile from asc_profile.py. Nothing here
revokes a certificate one of them uses, or a distribution certificate. When the data needed to decide is
missing, the command stops without revoking.

Usage: asc_certs.py --key-id ID --key-path AuthKey.p8 --issuer UUID <command> [options]
"""
import argparse
import base64
import json
import subprocess
import sys

from cryptography import x509
from cryptography.hazmat.primitives.serialization import Encoding

from asc_profile import BASE, Asc, token

DEVELOPMENT_TYPES = {"DEVELOPMENT", "IOS_DEVELOPMENT", "MAC_APP_DEVELOPMENT"}


def pages(asc: Asc, path: str) -> list[dict]:
    """Every item of a paged collection."""
    items: list[dict] = []
    while path:
        page = asc.call("GET", path)
        if "data" not in page:
            raise SystemExit(f"ASC GET {path}: no data in the response")
        items += page["data"]
        nxt = page.get("links", {}).get("next")
        path = nxt.removeprefix(BASE) if nxt else ""
    return items


def xcode_managed(profile_name: str) -> bool:
    """Profiles Xcode creates and replaces itself for automatic signing."""
    return "Team Provisioning Profile" in profile_name or profile_name.startswith("XC ")


def development(cert: dict) -> bool:
    return cert["attributes"]["certificateType"] in DEVELOPMENT_TYPES


def certificates(asc: Asc) -> list[dict]:
    return pages(asc, "/v1/certificates?limit=200")


def kept_by_profiles(asc: Asc) -> dict[str, list[str]]:
    """Certificate id -> names of the hand-made profiles that use it, each profile's certificates read in full."""
    used: dict[str, list[str]] = {}
    for profile in pages(asc, "/v1/profiles?limit=200"):
        name = profile["attributes"]["name"]
        if xcode_managed(name):
            continue
        for cert in pages(asc, f"/v1/profiles/{profile['id']}/certificates?limit=200"):
            used.setdefault(cert["id"], []).append(name)
    return used


def describe(cert: dict, used: dict[str, list[str]]) -> str:
    a = cert["attributes"]
    profiles = ", ".join(used.get(cert["id"], [])) or "-"
    return (f"{cert['id']} {a['certificateType']} \"{a.get('displayName') or a.get('name')}\" "
            f"serial={a.get('serialNumber')} exp={(a.get('expirationDate') or '')[:10]} profiles=[{profiles}]")


def keychain_ders() -> set[bytes]:
    """DER of every certificate in this Mac's keychain search list."""
    pem = subprocess.run(["security", "find-certificate", "-a", "-p"], capture_output=True, check=True).stdout
    return {c.public_bytes(Encoding.DER) for c in x509.load_pem_x509_certificates(pem)} if pem.strip() else set()


def created_here(certs: list[dict], before: set[str], ders: set[bytes]) -> list[dict]:
    """Development certificates absent from the snapshot whose content is in this keychain."""
    new = [c for c in certs if development(c) and c["id"] not in before]
    missing = [c["id"] for c in new if not c["attributes"].get("certificateContent")]
    if missing:
        raise SystemExit(f"no certificate content for {', '.join(missing)}: cannot tell whose they are; nothing revoked")
    return [c for c in new if base64.b64decode(c["attributes"]["certificateContent"]) in ders]


def refusals(asked: list[str], certs: list[dict], used: dict[str, list[str]]) -> list[str]:
    by_id = {c["id"]: c for c in certs}
    reasons = []
    for cid in asked:
        cert = by_id.get(cid)
        if cert is None:
            reasons.append(f"{cid}: not on the account")
        elif not development(cert):
            reasons.append(f"{cid}: {cert['attributes']['certificateType']} is not a development certificate")
        elif cid in used:
            reasons.append(f"{cid}: used by {', '.join(used[cid])}")
    return reasons


def revoke(asc: Asc, certs: list[dict], used: dict[str, list[str]]) -> None:
    for cert in certs:
        asc.call("DELETE", f"/v1/certificates/{cert['id']}")
        print(f"revoked {describe(cert, used)}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--key-id", required=True)
    ap.add_argument("--key-path", required=True)
    ap.add_argument("--issuer", required=True)
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    by_id = sub.add_parser("revoke")
    by_id.add_argument("--id", dest="ids", action="append", required=True)
    snap = sub.add_parser("snapshot")
    snap.add_argument("--out", required=True)
    new = sub.add_parser("revoke-new")
    new.add_argument("--since", required=True)
    args = ap.parse_args()

    asc = Asc(token(args.key_id, args.key_path, args.issuer))
    certs = certificates(asc)
    if args.command == "snapshot":
        ids = sorted(c["id"] for c in certs if development(c))
        with open(args.out, "w") as fh:
            json.dump(ids, fh)
        print(f"{len(ids)} development certificates on the account")
        return 0

    used = kept_by_profiles(asc)
    if args.command == "list":
        for cert in certs:
            print(describe(cert, used))
        print(f"{len(certs)} certificates")
    elif args.command == "revoke":
        reasons = refusals(args.ids, certs, used)
        if reasons:
            raise SystemExit("nothing revoked:\n  " + "\n  ".join(reasons))
        revoke(asc, [c for c in certs if c["id"] in set(args.ids)], used)
    else:
        with open(args.since) as fh:
            before = set(json.load(fh))
        mine = [c for c in created_here(certs, before, keychain_ders()) if c["id"] not in used]
        if not mine:
            print("this run created no development certificate that is still on the account")
        revoke(asc, mine, used)
    return 0


if __name__ == "__main__":
    sys.exit(main())
